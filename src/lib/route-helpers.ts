import { NextResponse } from "next/server";
import { createClient as createSessionClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { engagementFor, type EngagementCtx } from "@/lib/engagement-data";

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

export async function ownerRequest(): Promise<{ ok: true; admin: any; userId: string } | { ok: false; res: NextResponse }> {
  const user = await sessionUser();
  if (!user) return { ok: false, res: fail("Not authenticated", 401) };
  const admin = createAdminClient();
  const { data: me } = await admin.from("users").select("is_platform_owner").eq("id", user.id).maybeSingle();
  if (!me?.is_platform_owner) return { ok: false, res: fail("Only an admin can do this.", 403) };
  return { ok: true, admin, userId: user.id };
}

export const fileSafe = (s: string) => (s || "").replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "Client";
export const today = () => new Date().toISOString().slice(0, 10);
