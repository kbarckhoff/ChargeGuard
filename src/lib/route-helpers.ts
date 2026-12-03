import { NextResponse } from "next/server";
import { createClient as createSessionClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { resolveWorkspace } from "@/lib/workspace";
import { engagementFor, ruleValidationOff, type EngagementCtx } from "@/lib/engagement-data";
import { VALIDATION_ACK_LABEL, VALIDATION_OFF_TEXT, validationAckOf } from "@/lib/greg-model";

// Small helpers for the Greg-model route handlers (summary, workbooks,
// history, client settings, rule library).

export const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

export function xlsxResponse(buf: Buffer | Uint8Array, filename: string, extraHeaders: Record<string, string> = {}) {
  return new NextResponse(new Uint8Array(buf), {
    headers: { "Content-Type": XLSX_TYPE, "Content-Disposition": `attachment; filename="${filename.replace(/[^A-Za-z0-9._ -]/g, "_")}"`, ...extraHeaders },
  });
}

export const fail = (error: string, status = 400) => NextResponse.json({ error }, { status });

export async function sessionUser() {
  const sc = await createSessionClient();
  const { data: { user } } = await sc.auth.getUser();
  return user;
}

/** Signed-in user + the engagement (must belong to the active client). */
export async function engagementRequest(auditId: string | null | undefined, opts: { write?: boolean } = {}):
  Promise<{ ok: true; admin: any; ctx: EngagementCtx } | { ok: false; res: NextResponse }> {
  const user = await sessionUser();
  if (!user) return { ok: false, res: fail("Not authenticated", 401) };
  const admin = createAdminClient();
  const ctx = await engagementFor(admin, user.id, auditId);
  if (!ctx) return { ok: false, res: fail("Engagement not found for this client", 404) };
  if (opts.write && ctx.locked) return { ok: false, res: fail("This engagement is completed and locked. It is read-only.", 409) };
  return { ok: true, admin, ctx };
}

/** A platform owner, or an Admin of the active workspace (Rule library, clients, people). */
export async function wsAdminRequest(): Promise<{ ok: true; admin: any; userId: string; workspaceId: string | null; isPlatformOwner: boolean } | { ok: false; res: NextResponse }> {
  const user = await sessionUser();
  if (!user) return { ok: false, res: fail("Not authenticated", 401) };
  const admin = createAdminClient();
  const ws = await resolveWorkspace(admin, user.id);
  if (!ws.isWsAdmin) return { ok: false, res: fail("Only an admin can do this.", 403) };
  return { ok: true, admin, userId: user.id, workspaceId: ws.workspaceId, isPlatformOwner: ws.isPlatformOwner };
}

export async function ownerRequest(): Promise<{ ok: true; admin: any; userId: string } | { ok: false; res: NextResponse }> {
  const user = await sessionUser();
  if (!user) return { ok: false, res: fail("Not authenticated", 401) };
  const admin = createAdminClient();
  const { data: me } = await admin.from("users").select("is_platform_owner").eq("id", user.id).maybeSingle();
  if (!me?.is_platform_owner) return { ok: false, res: fail("Only an admin can do this.", 403) };
  return { ok: true, admin, userId: user.id };
}

/**
 * Client downloads (workbooks, Start Here, SOW drafts) are blocked while rule
 * validation is off, until someone acknowledges it once for this engagement.
 * Returns the error response to send, or null when the download may go ahead.
 */
export async function clientExportGate(admin: any, ctx: EngagementCtx): Promise<NextResponse | null> {
  if (validationAckOf(ctx.audit)) return null;
  if (!(await ruleValidationOff(admin, ctx.orgId))) return null;
  return fail(`${VALIDATION_OFF_TEXT} Client files are blocked for this engagement until you tick "${VALIDATION_ACK_LABEL}" on Reports or Workbooks, or validate rules in the Rule library.`, 409);
}

export const fileSafe = (s: string) => (s || "").replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "Client";
export const today = () => new Date().toISOString().slice(0, 10);
