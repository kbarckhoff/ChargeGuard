import { NextResponse } from "next/server";
import { fail, ownerRequest } from "@/lib/route-helpers";
import { runReferenceStep, loaderKind, refreshStatusCode } from "@/lib/reference-dispatch";
import { STEP_BUDGET_MS } from "@/lib/reference-wave4-load";

export const runtime = "nodejs";
// 300 s (Vercel fluid compute limit): reading one CMS change-request PDF can take close to a minute.
export const maxDuration = 300;
const BUDGET_MS = Math.max(STEP_BUDGET_MS, (maxDuration - 60) * 1000);

// One refresh route for every reference source on the References page.
// Platform admin only. Calls the same loader the cron uses for the key.
//
// POST JSON { key, restart?, only?, full? }
//   key      a registry key (reference-sources.ts), e.g. "asp", "level_benchmarks"
//   restart  start a resumable load from the beginning instead of resuming it
//   only     level_benchmarks: ["em"] or ["apc"] loads one half
//   full     clia_waived: rebuild from every change request since 2010
// Answers 200 { status: "loaded" }, 202 { status: "partial", next: true,
// progress: { label, done, total } } (call again to continue), 422
// { status: "failed", error }, 400 for a manual source or an unknown key.
export async function POST(request: Request) {
  const t0 = Date.now();
  const auth = await ownerRequest();
  if (!auth.ok) return auth.res;
  const body = await request.json().catch(() => ({}));
  const key = String(body?.key || "");
  if (!key || !loaderKind(key)) return fail(key ? `Unknown or unsupported reference source "${key}".` : "Send the source key.", 400);
  const only = Array.isArray(body?.only) ? body.only.filter((k: any) => k === "em" || k === "apc") : undefined;
  try {
    const r = await runReferenceStep(auth.admin, key, { deadline: t0 + BUDGET_MS, restart: !!body?.restart, only: only?.length ? only : undefined, full: !!body?.full });
    return NextResponse.json({ ok: r.status === "loaded", ...r }, { status: refreshStatusCode(r) });
  } catch (e: any) {
    return fail(`The ${key} refresh failed: ${e?.message || "unknown error"}`, 500);
  }
}
