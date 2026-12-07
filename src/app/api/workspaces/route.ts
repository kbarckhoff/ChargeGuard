import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { fail, ownerRequest } from "@/lib/route-helpers";
import { ACTIVE_ORG_COOKIE } from "@/lib/active-org";
import { ACTIVE_WS_COOKIE } from "@/lib/workspace";
import { PRODUCT } from "@/lib/product";
import { seedRuleLibrary } from "@/lib/rule-library";
import { createAccount } from "@/lib/accounts";

export const runtime = "nodejs";

const COOKIE = { httpOnly: true, secure: true, sameSite: "lax" as const, path: "/", maxAge: 60 * 60 * 24 * 90 };

// POST /api/workspaces  (platform owners only)
//   { action: "switch", workspace_id }                    open another workspace
//   { action: "create", name, admin_name?, admin_email? }  new workspace + Rule library + its first Admin
//   { action: "rename", workspace_id, name }
//   { action: "move_client", org_id, workspace_id }        move a client (and its engagements) to another workspace
export async function POST(request: Request) {
  const r = await ownerRequest();
  if (!r.ok) return r.res;
  const { admin, userId } = r;
  const b = await request.json().catch(() => ({}));
  const action = String(b?.action || "");
  const jar = await cookies();

  const wsExists = async (id: string) => {
    const { data } = await admin.from("workspaces").select("id, name").eq("id", id).eq("product", PRODUCT).maybeSingle();
    return data as { id: string; name: string } | null;
  };

  if (action === "switch") {
    const ws = await wsExists(String(b.workspace_id || ""));
    if (!ws) return fail("Unknown workspace", 404);
    jar.set(ACTIVE_WS_COOKIE, ws.id, COOKIE);
    jar.delete(ACTIVE_ORG_COOKIE);
    return NextResponse.json({ ok: true });
  }

  if (action === "create") {
    const name = String(b.name || "").trim().slice(0, 120);
    if (!name) return fail("Name the workspace.");
    const email = String(b.admin_email || "").trim().toLowerCase();
    if (email && !/.+@.+\..+/.test(email)) return fail("Enter a valid email for the workspace Admin.");
    // An existing sign-in (for example one made earlier for ChargeGuard) becomes this workspace's
    // Admin; it can't already belong to another Converge workspace or be a platform owner.
    let existing: { id: string; workspace_id: string | null; is_platform_owner: boolean } | null = null;
    if (email) {
      const { data: taken } = await admin.from("users").select("id, workspace_id, is_platform_owner").ilike("email", email.replace(/[\\%_]/g, "\\$&")).maybeSingle();
      if (taken?.is_platform_owner) return fail("That email is a platform owner; they can already open every workspace.", 409);
      if (taken?.workspace_id) return fail("That person already belongs to another workspace. Move them from Admin instead.", 409);
      existing = (taken as any) || null;
    }
    const { data: ws, error } = await admin.from("workspaces").insert({ name, product: PRODUCT, created_by: userId }).select("id, name").single();
    if (error || !ws) return fail(error?.message || "Could not create the workspace", 500);
    // Its own Rule library, every rule Not started, so validation is on from the first run.
    const seeded = await seedRuleLibrary(admin, ws.id, userId);
    let account: any = null;
    if (existing) {
      const { error: ue } = await admin.from("users").update({ workspace_id: ws.id, app_role: "super_user" }).eq("id", existing.id);
      if (ue) return NextResponse.json({ ok: true, workspace: ws, rulesSeeded: !seeded.error, error: `Workspace created, but the existing account couldn't be added: ${ue.message}` });
      account = { existing: true };
    } else if (email) {
      const { data: me } = await admin.from("users").select("full_name").eq("id", userId).maybeSingle();
      const res = await createAccount(admin, {
        email, fullName: b.admin_name, appRole: "super_user", orgId: null, workspaceId: ws.id,
        inviterName: me?.full_name || "Converge", placeName: ws.name, origin: new URL(request.url).origin,
      });
      if (!res.ok) return NextResponse.json({ ok: true, workspace: ws, rulesSeeded: !seeded.error, error: `Workspace created, but the Admin account wasn't: ${res.error}` });
      account = { emailed: res.emailed, tempPassword: res.tempPassword };
    }
    return NextResponse.json({ ok: true, workspace: ws, rulesSeeded: !seeded.error, account });
  }

  if (action === "rename") {
    const ws = await wsExists(String(b.workspace_id || ""));
    const name = String(b.name || "").trim().slice(0, 120);
    if (!ws) return fail("Unknown workspace", 404);
    if (!name) return fail("Name the workspace.");
    const { error } = await admin.from("workspaces").update({ name }).eq("id", ws.id);
    if (error) return fail(error.message, 500);
    return NextResponse.json({ ok: true });
  }

  if (action === "move_client") {
    const ws = await wsExists(String(b.workspace_id || ""));
    if (!ws) return fail("Unknown workspace", 404);
    const orgId = String(b.org_id || "");
    const { data: org } = await admin.from("organizations").select("id").eq("id", orgId).eq("product", PRODUCT).maybeSingle();
    if (!org) return fail("Unknown client", 404);
    const { error } = await admin.from("organizations").update({ workspace_id: ws.id }).eq("id", orgId);
    if (error) return fail(error.message, 500);
    // Access grants from people outside the new workspace no longer apply.
    const { data: members } = await admin.from("org_members").select("user_id").eq("org_id", orgId);
    const ids = (members || []).map((m: any) => m.user_id);
    if (ids.length) {
      const { data: us } = await admin.from("users").select("id, workspace_id, is_platform_owner").in("id", ids);
      const drop = (us || []).filter((u: any) => !u.is_platform_owner && u.workspace_id !== ws.id).map((u: any) => u.id);
      if (drop.length) await admin.from("org_members").delete().eq("org_id", orgId).in("user_id", drop);
    }
    return NextResponse.json({ ok: true });
  }

  return fail("Unknown action");
}
