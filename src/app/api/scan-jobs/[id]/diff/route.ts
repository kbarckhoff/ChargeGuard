import { NextResponse } from "next/server";
import { engagementRequest } from "@/lib/route-helpers";
import { latestDiffFor } from "@/lib/scan-jobs";
import { diffPage } from "@/lib/run-diff";

// GET /api/scan-jobs/<auditId>/diff?kind=new|resolved|changed&page=1&pageSize=100
// The re-run comparison of the engagement's latest finished run against the run
// before it (matched by finding-carry's key). Without `kind`, all three lists'
// first pages. Note: the path segment here is the engagement (audit) id.
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id: auditId } = await params;
  const r = await engagementRequest(auditId);
  if (!r.ok) return r.res;
  const sp = new URL(request.url).searchParams;
  const page = Number(sp.get("page") || 1), pageSize = Number(sp.get("pageSize") || 100);
  const kind = sp.get("kind");
  const latest = await latestDiffFor(r.admin, auditId);
  const d = latest?.diff ?? null;
  const summary = d ? { new: d.counts.new, resolved: d.counts.resolved, changed: d.counts.changed, unchanged: d.counts.unchanged, at: d.at, first_run: d.first_run, truncated: d.truncated } : null;
  if (kind === "new" || kind === "resolved" || kind === "changed") {
    return NextResponse.json({ jobId: latest?.jobId ?? null, summary, ...diffPage(d, kind, page, pageSize) });
  }
  if (kind) return NextResponse.json({ error: "kind must be new, resolved or changed" }, { status: 400 });
  return NextResponse.json({
    jobId: latest?.jobId ?? null, summary,
    new: diffPage(d, "new", page, pageSize), resolved: diffPage(d, "resolved", page, pageSize), changed: diffPage(d, "changed", page, pageSize),
  });
}
