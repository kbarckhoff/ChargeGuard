import { NextResponse } from "next/server";
import { PRODUCT } from "@/lib/product";
import { fail, wsAdminRequest } from "@/lib/route-helpers";

export const runtime = "nodejs";

// POST /api/team/grant { email, orgIds: string[], replace?: boolean }  (admin only)
// Client access for an analyst: org_members rows for each selected client of
// this product. Used after /api/team/invite (which creates the account in the
// first client) to grant the rest. replace=true also removes grants that are
// not in orgIds (the home org is never removed).
export async function POST(request: Request) {
  const r = await wsAdminRequest();
  if (!r.ok) return r.res;
  const { admin, workspaceId, isPlatformOwner } = r;
  const b = await request.json().catch(() => ({}));
  const email = String(b?.email || "").trim().toLowerCase();
  const orgIds: string[] = Array.isArray(b?.orgIds) ? b.orgIds.map(String) : [];
  if (!email) return fail("Missing email");

  // Case-insensitive exact match: escape the LIKE wildcards (_ and % are legal in emails).
  const { data: u } = await admin.from("users").select("id, org_id, workspace_id").ilike("email", email.replace(/[\\%_]/g, "\\$&")).maybeSingle();
  if (!u) return fail("User not found", 404);
  if (workspaceId && !isPlatformOwner && u.workspace_id !== workspaceId) return fail("That person isn't in this workspace.", 403);
  // Only clients in the active workspace can be granted.
  let vq = admin.from("organizations").select("id").eq("product", PRODUCT).in("id", orgIds);
  if (workspaceId) vq = vq.eq("workspace_id", workspaceId);
  const { data: valid } = orgIds.length ? await vq : { data: [] as { id: string }[] };
  const ids: string[] = (valid || []).map((o: any) => o.id as string);
  if (ids.length) {
    const { error } = await admin.from("org_members").upsert(ids.map((org_id: string) => ({ user_id: u.id, org_id })), { onConflict: "user_id,org_id" });
    if (error) return fail(error.message, 500);
  }
  if (b?.replace) {
    const { data: cur } = await admin.from("org_members").select("org_id").eq("user_id", u.id);
    const drop = (cur || []).map((m: any) => m.org_id as string).filter((id: string) => !ids.includes(id) && id !== u.org_id);
    if (drop.length) await admin.from("org_members").delete().eq("user_id", u.id).in("org_id", drop);
  }
  return NextResponse.json({ ok: true, granted: ids.length });
}
