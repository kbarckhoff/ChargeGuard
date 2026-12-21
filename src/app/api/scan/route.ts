// Converge scan endpoint (synchronous, for small inputs).
// Starts a background scan job (src/lib/scan-jobs.ts) and drives it in this
// request, so it runs the same engine as the Run step. When the inputs are too
// large to finish here, it answers 202 with the job id; the Run step (or another
// POST /api/scan-jobs/<id>/step caller) carries the job on. The pre-job route
// (scan-route-v2.ts, with the legacy status / tier / exception / lagging-EHR /
// phase logic and the pre-migration insert fallback) was removed.
import { NextResponse } from "next/server";
import { engagementRequest } from "@/lib/route-helpers";
import { startScanJob, driveScanJob, runResultOf, publicJob } from "@/lib/scan-jobs";

// Vercel function limit: 60 s keeps the route valid on every plan (vercel.json does not raise it).
export const runtime = "nodejs";
export const maxDuration = 300;

export async function POST(request: Request) {
  try {
    const body = await request.json().catch(() => ({}));
    const auditId = body?.auditId as string | undefined;
    if (!auditId) return NextResponse.json({ error: "Missing auditId" }, { status: 400 });
    const r = await engagementRequest(auditId, { write: true });
    if (!r.ok) return r.res;
    const { admin, ctx } = r;

    const started = await startScanJob(admin, { auditId, orgId: ctx.orgId, userId: ctx.userId, audit: ctx.audit, settings: ctx.settings });
    if (!started.ok) {
      const msg = started.status === 409 ? "A scan is already running for this engagement. Please wait for it to finish." : started.error;
      return NextResponse.json({ error: msg, job: publicJob(started.job) }, { status: started.status });
    }
    const out = await driveScanJob(admin, started.job.id, Date.now() + (maxDuration - 25) * 1000);
    if (out.failed) return NextResponse.json({ error: out.job?.error || "Scan failed", job: publicJob(out.job) }, { status: 500 });
    if (!out.done) {
      return NextResponse.json({
        success: true, running: true, jobId: started.job.id, job: publicJob(out.job),
        message: "The analysis is still running in the background. Open Setup, Run to follow it.",
      }, { status: 202 });
    }
    return NextResponse.json({ ...runResultOf(out.job), itemsScanned: out.job?.config?.state?.inputs?.row_counts?.charge_items ?? 0, totalFindings: out.job?.progress?.result?.findings ?? 0 });
  } catch (err: any) {
    console.error("Scan error:", err?.message || err);
    return NextResponse.json({ error: "Scan failed", detail: err?.message }, { status: 500 });
  }
}
