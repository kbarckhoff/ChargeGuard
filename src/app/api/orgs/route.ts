import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { createClient as createSessionClient } from "@/lib/supabase/server";
import { cookies } from "next/headers";
import { ACTIVE_ORG_COOKIE, resolveActiveOrg, listAccessibleOrgs } from "@/lib/active-org";
import { ACTIVE_WS_COOKIE, resolveWorkspace } from "@/lib/workspace";
import { getActor } from "@/lib/roles";
import { PRODUCT } from "@/lib/product";

export const runtime = "nodejs";

const admin = () =>
  createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

// GET: who am I + which client is active + (platform owners) the list of clients.
export async function GET() {
  try {
    const sc = await createSessionClient();
    const { data: { user } } = await sc.auth.getUser();
    if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
    const db = admin();
    const r = await resolveActiveOrg(db, user.id);
    const { orgId, ownOrg, isPlatformOwner } = r;
    // Clients in the active workspace (all of them for owners and workspace Admins).
    const orgs = await listAccessibleOrgs(db, user.id, r);
    const ws = await resolveWorkspace(db, user.id);
    const actor = await getActor(db, user.id);
    return NextResponse.json({
      isPlatformOwner, activeOrgId: orgId, ownOrg, orgs, appRole: actor.appRole, canAssign: actor.canAssign,
      isSuper: actor.isSuper || r.isWsAdmin, isWsAdmin: r.isWsAdmin,
      workspaces: ws.workspaces, activeWorkspaceId: ws.workspaceId,
    });
  } catch (e: any) {
    return NextResponse.json({ error: e?.message }, { status: 500 });
  }
}

// POST: platform owner sets the active client (cookie). {org_id}
export async function POST(request: Request) {
  try {
    const sc = await createSessionClient();
    const { data: { user } } = await sc.auth.getUser();
    if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
    const db = admin();
    const { data: me } = await db.from("users").select("is_platform_owner, org_id").eq("id", user.id).single();
    const ws = await resolveWorkspace(db, user.id);

    const { org_id } = await request.json();
    if (!org_id) return NextResponse.json({ error: "Missing org_id" }, { status: 400 });
    let { data: o, error: oErr } = await db.from("organizations").select("id, workspace_id").eq("id", org_id).eq("product", PRODUCT).maybeSingle();
    if (oErr) ({ data: o } = await db.from("organizations").select("id").eq("id", org_id).eq("product", PRODUCT).maybeSingle());
    if (!o?.id) return NextResponse.json({ error: "Unknown client" }, { status: 404 });
    const orgWs = (o as any).workspace_id || null;

    // Platform owners may switch to any client (the active workspace follows it);
    // a workspace Admin to any client in their workspace; everyone else only to a
    // client they belong to (their home org or an org_members grant).
    if (!me?.is_platform_owner) {
      let allowed = ws.isWsAdmin && !!ws.workspaceId && orgWs === ws.workspaceId;
      if (!allowed) allowed = me?.org_id === org_id;
      if (!allowed) {
        const { data: m } = await db.from("org_members").select("org_id").eq("user_id", user.id).eq("org_id", org_id).maybeSingle();
        allowed = !!m?.org_id;
      }
      if (!allowed) return NextResponse.json({ error: "Not allowed" }, { status: 403 });
    } else if (orgWs) {
      (await cookies()).set(ACTIVE_WS_COOKIE, orgWs, { httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: 60 * 60 * 24 * 90 });
    }

    (await cookies()).set(ACTIVE_ORG_COOKIE, org_id, {
      httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: 60 * 60 * 24 * 90,
    });
    return NextResponse.json({ ok: true });
  } catch (e: any) {
    return NextResponse.json({ error: e?.message }, { status: 500 });
  }
}
