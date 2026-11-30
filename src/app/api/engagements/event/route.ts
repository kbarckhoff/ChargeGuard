import { NextResponse } from "next/server";
import { logEvent } from "@/lib/engagement-data";
import { engagementRequest, fail } from "@/lib/route-helpers";

export const runtime = "nodejs";

// POST /api/engagements/event { auditId, action, detail? }
// History rows for user actions that happen through other routes (for example
// completing an engagement via /api/audits/status). Only known actions.
const ALLOWED = new Set(["Completed engagement", "Reopened engagement", "Downloaded report", "Re-ran answered rules"]);

export async function POST(request: Request) {
  const body = await request.json().catch(() => ({}));
  const r = await engagementRequest(body?.auditId);
  if (!r.ok) return r.res;
  const action = String(body?.action || "");
  if (!ALLOWED.has(action)) return fail("Unknown action");
  await logEvent(r.admin, { auditId: r.ctx.audit.id, orgId: r.ctx.orgId, actor: r.ctx.userId, action, detail: String(body?.detail || "").slice(0, 500) });
  return NextResponse.json({ ok: true });
}
