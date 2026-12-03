import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { createClient as createSessionClient } from "@/lib/supabase/server";
import { getActor } from "@/lib/roles";
import { resolveWorkspace } from "@/lib/workspace";

const admin = () => createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { autoRefreshToken: false, persistSession: false } });

// Update a member's department memberships and/or active status. Callers must be
// in the same org (or platform owner).
export async function POST(request: Request) {
  try {
    const sc = await createSessionClient();
    const { data: { user } } = await sc.auth.getUser();
    if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });

    const db = admin();
    const { data: me } = await db.from("users").select("org_id, is_platform_owner").eq("id", user.id).single();
    if (!me) return NextResponse.json({ error: "No account" }, { status: 404 });
    const ws = await resolveWorkspace(db, user.id);

    const { user_id, department_ids, is_active, app_role, department, can_manage_peers } = await request.json();
    if (!user_id) return NextResponse.json({ error: "Missing user_id" }, { status: 400 });

    const { data: target } = await db.from("users").select("id, org_id, is_platform_owner, workspace_id").eq("id", user_id).single();
    if (!target) return NextResponse.json({ error: "User not found" }, { status: 404 });
    // Platform owners: anyone. Workspace Admins: people in their workspace. Others: their own client.
    const sameScope = ws.workspaceId && ws.isWsAdmin ? target.workspace_id === ws.workspaceId : target.org_id === me.org_id;
    if (!me.is_platform_owner && !sameScope) {
      return NextResponse.json({ error: "Not allowed" }, { status: 403 });
    }
    // Role, access and active status are admin changes: platform owner or super
    // user only, and only a platform owner may change another platform owner.
    const actor = await getActor(db, user.id);
    const adminChange = app_role !== undefined || can_manage_peers !== undefined || is_active !== undefined;
    if (adminChange && !actor.isSuper && !ws.isWsAdmin) return NextResponse.json({ error: "Only an admin can change roles or access" }, { status: 403 });
    if (target.is_platform_owner && !me.is_platform_owner) return NextResponse.json({ error: "Not allowed" }, { status: 403 });

    const userUpdates: Record<string, unknown> = {};
    if (typeof is_active === "boolean") userUpdates.is_active = is_active;
    if (["super_user", "analyst", "member"].includes(app_role)) userUpdates.app_role = app_role;
    if (typeof department === "string") userUpdates.department = department.trim() || null;
    if (typeof can_manage_peers === "boolean") userUpdates.can_manage_peers = can_manage_peers;
    if (Object.keys(userUpdates).length) {
      await db.from("users").update(userUpdates).eq("id", user_id);
    }

    if (Array.isArray(department_ids)) {
      await db.from("user_departments").delete().eq("user_id", user_id);
      if (department_ids.length) {
        await db.from("user_departments").insert(
          department_ids.map((d: string) => ({ user_id, department_id: d, org_id: target.org_id })),
        );
      }
    }

    return NextResponse.json({ ok: true });
  } catch (e: any) {
    return NextResponse.json({ error: e?.message }, { status: 500 });
  }
}
