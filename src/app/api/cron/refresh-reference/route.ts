import { NextResponse, after } from "next/server";
import { dueFromLoaded, allSourceStatus, type LoadedSourceRow } from "@/lib/reference-sources";
import { runReferenceStep, runReferenceUntil, loaderKind, type RefreshStep } from "@/lib/reference-dispatch";
import { createAdminClient } from "@/lib/supabase/admin";
import { computeRefSignatures, recheckRuleValidations } from "@/lib/rule-revalidation";

// Vercel Cron hits this every day (see vercel.json). It reads what is loaded
// (cms_reference_sources) and refreshes every free source that was never
// loaded, failed last time, or was loaded before the latest CMS release date.
// Nobody has to press a button: new releases load the day they are due and a
// failed load retries the next day. It refreshes each source through the same
// loaders as the References page button (reference-dispatch.ts), validating each
// download before it replaces live data. Guarded by CRON_SECRET so only the
// scheduler (or an authorized manual trigger) can run it.
//
// One request has 60 s. Resumable sources (level benchmarks, CLIA) loop here
// until 45 s are used, saving progress as they go; whatever is left (a partial
// resumable source, or sources not started) is continued by a follow-up request
// to this route (?force=<key>&chain=<n>, at most 20 links), sent after the
// response. The GitHub Action (scripts/refresh-reference.mjs) also loads every
// source without a time limit.
export const dynamic = "force-dynamic";
// 300 s (Vercel fluid compute limit): reading one CMS change-request PDF can take close to a minute.
export const runtime = "nodejs";
export const maxDuration = 300;

const BUDGET_MS = 240_000;
const MAX_CHAIN = 20;

function authorized(req: Request): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false; // must be configured
  const auth = req.headers.get("authorization");
  if (auth === `Bearer ${secret}`) return true; // Vercel Cron sends this
  const url = new URL(req.url);
  return url.searchParams.get("secret") === secret;
}

export async function GET(req: Request) {
  const t0 = Date.now();
  if (!authorized(req)) {
    return NextResponse.json({ error: "Unauthorized (set CRON_SECRET and send it)" }, { status: 401 });
  }

  const url = new URL(req.url);
  // ?dry=1 reports what WOULD refresh without pulling anything.
  const dry = url.searchParams.get("dry") === "1";
  // ?force=<key>[,<key>] refreshes those sources regardless of their due date (manual trigger, and the continuation link).
  const force = (url.searchParams.get("force") || "").split(",").map((s) => s.trim()).filter(Boolean);
  const chain = Math.max(0, parseInt(url.searchParams.get("chain") || "0", 10) || 0);

  const db = createAdminClient();
  let loaded: LoadedSourceRow[] = [];
  if (!force.length) {
    const { data } = await db.from("cms_reference_sources").select("key, status, last_refreshed, vintage");
    loaded = (data as any[]) || [];
  }
  const due = (force.length
    ? allSourceStatus().filter((s) => force.includes(s.key))
    : dueFromLoaded(loaded)
  ).filter((s) => s.free && s.cadence !== "manual" && loaderKind(s.key) && loaderKind(s.key) !== "manual");

  if (dry) {
    return NextResponse.json({
      dry: true,
      now: new Date().toISOString(),
      due: due.map((s) => ({ key: s.key, name: s.name, nextDue: s.nextDue, cmsUrl: s.cmsUrl, loader: loaderKind(s.key) })),
    });
  }

  const deadline = t0 + BUDGET_MS;
  const results: RefreshStep[] = [];
  const deferred: string[] = [];
  for (const s of due) {
    // Do not start another source with less than 15 s left; it goes to the follow-up request.
    if (results.length && deadline - Date.now() < 15_000) { deferred.push(s.key); continue; }
    // Each loader downloads, validates, and (on pass) swaps in the new data.
    // A validation failure keeps the current data and records the error.
    results.push(loaderKind(s.key) === "resumable" ? await runReferenceUntil(db, s.key, deadline) : await runReferenceStep(db, s.key));
  }

  const refreshed = results.filter((r) => r.status === "loaded");
  // New reference files: recompute the reference structure rules rely on (status indicators,
  // NCCI modifier indicators) and re-open only the validated rules that changed.
  let recheck: { reopened: number } | null = null;
  if (refreshed.some((r) => ["addendum_b", "ncci_ptp"].includes(r.key))) {
    try {
      const sigs = await computeRefSignatures(db);
      const rr = await recheckRuleValidations(db, { sigs });
      recheck = { reopened: rr.reopened.length };
    } catch { /* the Rule library re-checks when it next opens */ }
  }
  const failed = results.filter((r) => r.status === "failed");
  const partial = results.filter((r) => r.status === "partial");
  const continueKeys = [...partial.map((r) => r.key), ...deferred];
  let continuation: string | null = null;
  if (continueKeys.length && chain < MAX_CHAIN) {
    const next = new URL(url.origin + url.pathname);
    next.searchParams.set("force", continueKeys.join(","));
    next.searchParams.set("chain", String(chain + 1));
    continuation = next.pathname + next.search;
    // After the response: start the follow-up request. It runs as its own
    // function call; this one only waits long enough for it to be accepted.
    after(async () => {
      try {
        await fetch(next.toString(), { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` }, signal: AbortSignal.timeout(5_000) });
      } catch { /* the follow-up keeps running after this side stops waiting */ }
    });
  }

  return NextResponse.json({
    now: new Date().toISOString(),
    checked: due.length,
    refreshed: refreshed.map((r) => ({ key: r.key, rows: r.rows, vintage: r.vintage })),
    failed: failed.map((r) => ({ key: r.key, error: r.error })),
    partial: partial.map((r) => ({ key: r.key, progress: r.progress?.label })),
    deferred,
    continuation,
    recheck,
  }, { status: failed.length ? 207 : 200 });
}
