import { NextResponse, after } from "next/server";
import { kickAdvance, originOf } from "@/lib/scan-advance";
import { engagementRequest, fail } from "@/lib/route-helpers";
import { startScanJob, activeJobFor, latestJobFor, publicJob, runResultOf, schemaProblem } from "@/lib/scan-jobs";

export const maxDuration = 300;

// POST /api/scan-jobs { auditId }   start a background scan for the engagement
// GET  /api/scan-jobs?auditId=      the unfinished job (to resume after a reload), else the latest one
export async function POST(request: Request) {
  try {
    const body = await request.json().catch(() => ({}));
    const r = await engagementRequest(body?.auditId, { write: true });
    if (!r.ok) return r.res;
    const { admin, ctx } = r;
    const started = await startScanJob(admin, { auditId: ctx.audit.id, orgId: ctx.orgId, userId: ctx.userId, audit: ctx.audit, settings: ctx.settings });
    if (!started.ok) {
      // Already running: make sure the server is carrying it (a stalled run picks up again on Run).
      const runningId = started.status === 409 ? String((started.job as any)?.id || "") : "";
      if (runningId) { const origin = originOf(request); after(() => kickAdvance(origin, runningId)); }
      return NextResponse.json({ error: started.error, job: publicJob(started.job) }, { status: started.status });
    }
    // The server carries the run from here, so it finishes even if the page is closed (scan-advance.ts).
    const origin = originOf(request); const jobId = String((started.job as any)?.id || "");
    if (jobId) after(() => kickAdvance(origin, jobId));
    return NextResponse.json({ job: publicJob(started.job) });
  } catch (e: any) {
    return fail(`The run could not start (${e?.message || e})`, 500);
  }
}

export async function GET(request: Request) {
  const auditId = new URL(request.url).searchParams.get("auditId");
  const r = await engagementRequest(auditId);
  if (!r.ok) return r.res;
  const problem = await schemaProblem(r.admin);
  if (problem) return NextResponse.json({ job: null, active: false, migrationMissing: true, error: problem });
  const active = await activeJobFor(r.admin, r.ctx.audit.id);
  const job = active || (await latestJobFor(r.admin, r.ctx.audit.id));
  return NextResponse.json({ job: publicJob(job), active: !!active, result: job?.status === "done" ? runResultOf(job) : null });
}
