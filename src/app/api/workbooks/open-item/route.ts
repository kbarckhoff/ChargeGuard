import { NextResponse } from "next/server";
import { DEPARTMENTS } from "@/lib/greg-model";
import { QUESTION_BY_ID } from "@/lib/setup-questions";
import { logEvent } from "@/lib/engagement-data";
import { engagementRequest, fail } from "@/lib/route-helpers";

export const runtime = "nodejs";

// POST /api/workbooks/open-item { auditId, questionId, department }
// Adds a blocking setup question to a department's workbook (Open Items tab).
// Stored on audits.metadata.open_item_asks { q4: "Pharmacy" }.
export async function POST(request: Request) {
  const body = await request.json().catch(() => ({}));
  const r = await engagementRequest(body?.auditId, { write: true });
  if (!r.ok) return r.res;
  const { admin, ctx } = r;
  const qid = String(body?.questionId || "");
  const dept = String(body?.department || "");
  if (!QUESTION_BY_ID[qid]) return fail("Unknown setup question");
  if (!(DEPARTMENTS as readonly string[]).includes(dept)) return fail("Unknown department");

  const meta = (ctx.audit.metadata || {}) as Record<string, any>;
  const asks = { ...(meta.open_item_asks || {}), [qid]: dept };
  const { error } = await admin.from("audits").update({ metadata: { ...meta, open_item_asks: asks } }).eq("id", ctx.audit.id);
  if (error) return fail(error.message, 500);
  await logEvent(admin, { auditId: ctx.audit.id, orgId: ctx.orgId, actor: ctx.userId, action: "Added open item to workbook", dept, detail: `Setup question ${QUESTION_BY_ID[qid].n}` });
  return NextResponse.json({ ok: true, asks });
}
