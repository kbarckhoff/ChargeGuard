import { NextResponse, after } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getJob, stepScanJob, defaultScanConfig } from "@/lib/scan-jobs";
import { advanceToken, kickAdvance, originOf } from "@/lib/scan-advance";

export const runtime = "nodejs";
export const maxDuration = 300;

const ACTIVE = new Set(["queued", "running"]);
const MAX_WAITS = 200;       // consecutive "someone else holds the step" retries before giving up (~1 hour)
const MAX_ERRORS = 5;        // consecutive failed steps before giving up (the job keeps its place)

// POST /api/scan-jobs/<jobId>/advance   internal: one step of a run, then the next, without the browser.
// Called by the server only (x-converge-advance). Answers at once; the step runs after the response.
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (request.headers.get("x-converge-advance") !== advanceToken()) return NextResponse.json({ error: "Not allowed" }, { status: 403 });
  const { id } = await params;
  const sp = new URL(request.url).searchParams;
  const waits = Number(sp.get("attempt")) || 0;     // consecutive waits for a step another request holds
  const errors = Number(sp.get("errors")) || 0;     // consecutive failed steps
  const origin = originOf(request);
  after(async () => {
    const db = createAdminClient();
    const job = await getJob(db, id).catch(() => null);
    if (!job || !ACTIVE.has(String(job.status))) return;          // done, failed or gone: the chain ends
    const budget = Math.max(5_000, Math.min(defaultScanConfig().budgetMs, (maxDuration - 25) * 1000));
    try {
      const out = await stepScanJob(db, id, { budgetMs: budget });
      if (out.done || out.failed) return;
      if (out.busy) {
        // The open page (or another request) holds this step: wait and look again.
        if (waits < MAX_WAITS) await kickAdvance(origin, id, { delayMs: 15_000, attempt: waits + 1 });
        return;
      }
      await kickAdvance(origin, id, { attempt: 0 });
    } catch (e: any) {
      console.warn("[scan-advance] step failed:", e?.message || e);
      if (errors < MAX_ERRORS) await kickAdvance(origin, id, { delayMs: 5_000 * (errors + 1), errors: errors + 1 });
    }
  });
  return NextResponse.json({ ok: true }, { status: 202 });
}
