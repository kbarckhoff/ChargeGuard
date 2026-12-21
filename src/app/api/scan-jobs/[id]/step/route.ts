import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { engagementRequest, fail } from "@/lib/route-helpers";
import { getJob, stepScanJob, publicJob, runResultOf, defaultScanConfig } from "@/lib/scan-jobs";

// Each step stops starting new work after min(SCAN_STEP_BUDGET_MS, maxDuration - 25 s);
// the Run step calls it again until the job is done.
// Vercel function limit: 300 s (the Fluid compute maximum on every plan). Steps still stop new work at the
// budget so progress stays visible; the headroom covers a stage that cannot be split.
export const runtime = "nodejs";
export const maxDuration = 300;

// POST /api/scan-jobs/<jobId>/step   do one request's worth of the job and report progress
export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const job = await getJob(createAdminClient(), id);
    if (!job) return fail("Run not found", 404);
    const r = await engagementRequest(job.audit_id);
    if (!r.ok) return r.res;
    // Stop starting new work early enough that the slowest unit still ends inside the limit.
    const budget = Math.max(5_000, Math.min(defaultScanConfig().budgetMs, (maxDuration - 25) * 1000));
    const out = await stepScanJob(r.admin, id, { budgetMs: budget });
    return NextResponse.json({
      job: publicJob(out.job), busy: !!out.busy, done: out.done, failed: out.failed,
      result: out.done ? runResultOf(out.job) : null,
    });
  } catch (e: any) {
    return fail(`The run could not continue (${e?.message || e}). Try again.`, 500);
  }
}
