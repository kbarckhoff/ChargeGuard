import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { engagementRequest, fail } from "@/lib/route-helpers";
import { getJob, stepScanJob, publicJob, runResultOf, defaultScanConfig } from "@/lib/scan-jobs";

// Long enough for one stage unit on a hospital-sized file; each step stops
// starting new work after SCAN_STEP_BUDGET_MS (default 40 s).
export const maxDuration = 300;

// POST /api/scan-jobs/<jobId>/step   do one request's worth of the job and report progress
export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const job = await getJob(createAdminClient(), id);
    if (!job) return fail("Run not found", 404);
    const r = await engagementRequest(job.audit_id);
    if (!r.ok) return r.res;
    const budget = Math.min(defaultScanConfig().budgetMs, (maxDuration - 60) * 1000);
    const out = await stepScanJob(r.admin, id, { budgetMs: budget });
    return NextResponse.json({
      job: publicJob(out.job), busy: !!out.busy, done: out.done, failed: out.failed,
      result: out.done ? runResultOf(out.job) : null,
    });
  } catch (e: any) {
    return fail(`The run could not continue (${e?.message || e}). Try again.`, 500);
  }
}
