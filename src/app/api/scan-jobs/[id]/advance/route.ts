import { NextResponse, after } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getJob, stepScanJob, defaultScanConfig } from "@/lib/scan-jobs";
import { advanceToken, kickAdvance, originOf } from "@/lib/scan-advance";

export const runtime = "nodejs";
export const maxDuration = 300;

const ACTIVE = new Set(["queued", "running"]);
const WORK_MS = 255_000;     // keep stepping inside this invocation until about here, then hand off
const MIN_STEP_MS = 30_000;  // do not start a step with less time than this left
const MAX_HOPS = 30;         // hand-offs per run (each covers several steps); a guard against a stuck chain
const MAX_ERRORS = 5;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// POST /api/scan-jobs/<jobId>/advance   internal: carries a run on without the browser.
// Called by the server only (x-converge-advance). Answers at once, then runs as many steps as fit in this
// invocation and hands off to a fresh one only when time runs out. (A chain of one self-call per step is
// stopped by the platform's loop protection after a few hops; a run is only one or two hand-offs this way.)
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (request.headers.get("x-converge-advance") !== advanceToken()) return NextResponse.json({ error: "Not allowed" }, { status: 403 });
  const { id } = await params;
  const hop = Number(new URL(request.url).searchParams.get("attempt")) || 0;
  const origin = originOf(request);
  after(async () => {
    const t0 = Date.now();
    const db = createAdminClient();
    let errors = 0;
    while (Date.now() - t0 < WORK_MS - MIN_STEP_MS) {
      const job = await getJob(db, id).catch(() => null);
      if (!job || !ACTIVE.has(String(job.status))) return;          // done, failed or gone: nothing more to do
      const left = WORK_MS - (Date.now() - t0);
      const budget = Math.max(5_000, Math.min(defaultScanConfig().budgetMs, left - 20_000));
      try {
        const out = await stepScanJob(db, id, { budgetMs: budget });
        errors = 0;
        if (out.done || out.failed) return;
        if (out.busy) await sleep(10_000);   // the open page (or another request) holds this step
      } catch (e: any) {
        console.warn("[scan-advance] step failed:", e?.message || e);
        if (++errors >= MAX_ERRORS) return;
        await sleep(5_000 * errors);
      }
    }
    // Out of time in this invocation and the run is not finished: hand off to a fresh one.
    if (hop < MAX_HOPS) await kickAdvance(origin, id, { attempt: hop + 1 });
  });
  return NextResponse.json({ ok: true }, { status: 202 });
}
