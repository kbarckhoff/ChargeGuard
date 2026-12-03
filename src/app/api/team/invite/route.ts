import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { createClient as createSessionClient } from "@/lib/supabase/server";
import { sendEmail, renderEmail } from "@/lib/email";
import { createAccount } from "@/lib/accounts";
import { resolveActiveOrg } from "@/lib/active-org";
import { resolveWorkspace } from "@/lib/workspace";
import { getActor } from "@/lib/roles";

export const runtime = "nodejs";

const admin = () =>
  createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

// Invite = admin creates the account directly. The user gets a temporary
// password by email, is email-confirmed immediately, and is forced to change
// the password on first sign-in (must_change_password). Every sign-in also
// requires the emailed OTP. Any member may invite; a platform owner may target
// another org via org_id.
export async function POST(request: Request) {
  try {
    const sc = await createSessionClient();
    const { data: { user } } = await sc.auth.getUser();
    if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });

    const db = admin();
    const { data: me } = await db.from("users").select("org_id, is_platform_owner, full_name").eq("id", user.id).single();
    if (!me) return NextResponse.json({ error: "No account" }, { status: 404 });

    const { email, org_id, full_name: fullNameIn, app_role: appRoleIn, department } = await request.json();
    if (!email || !/.+@.+\..+/.test(email)) return NextResponse.json({ error: "A valid email is required" }, { status: 400 });
    // Only an admin (platform owner or workspace Admin) may give a new user an
    // elevated role; anyone else's invite creates a regular user.
    const inviter = await getActor(db, user.id);
    const ra = await resolveActiveOrg(db, user.id);
    const isAdmin = inviter.isSuper || ra.isWsAdmin;
    const appRole = isAdmin && ["super_user", "analyst", "member"].includes(appRoleIn) ? appRoleIn : "member";
    const dept = (department || "").toString().trim() || null;
    // The new person joins the active workspace. Admins may pick any client in
    // it as their home client; others add to the client they're working in.
    const workspaceId = ra.workspaceId;
    let targetOrg: string | null = ra.orgId || me.org_id || null;
    if (org_id && isAdmin) {
      const { data: o } = await db.from("organizations").select("id, workspace_id").eq("id", org_id).maybeSingle();
      if (!o?.id || (workspaceId && (o as any).workspace_id !== workspaceId)) return NextResponse.json({ error: "That client isn't in this workspace." }, { status: 403 });
      targetOrg = o.id;
    }
    if (!targetOrg && !isAdmin) return NextResponse.json({ error: "No client selected" }, { status: 400 });
    const cleanEmail = String(email).trim().toLowerCase();

    const origin = new URL(request.url).origin;
    const loginUrl = `${origin}/auth/login`;
    const { data: org } = targetOrg ? await db.from("organizations").select("name").eq("id", targetOrg).single() : { data: null as any };
    const { data: wsRow } = workspaceId ? await db.from("workspaces").select("name").eq("id", workspaceId).maybeSingle() : { data: null as any };
    const placeName = org?.name || wsRow?.name || null;

    // If this email already has an account, don't error: grant access to this
    // client (org_members) and email them that they've been added. Only within
    // the same workspace.
    const { data: existingUser } = await db.from("users").select("id, org_id, workspace_id").ilike("email", cleanEmail).maybeSingle();
    if (existingUser) {
      if (workspaceId && existingUser.workspace_id && existingUser.workspace_id !== workspaceId) {
        return NextResponse.json({ error: "That email already belongs to another workspace." }, { status: 409 });
      }
      if (!targetOrg) return NextResponse.json({ error: "That person already has an account." }, { status: 409 });
      const alreadyHome = existingUser.org_id === targetOrg;
      const { data: existingMember } = await db.from("org_members").select("org_id").eq("user_id", existingUser.id).eq("org_id", targetOrg).maybeSingle();
      if (alreadyHome || existingMember) {
        return NextResponse.json({ error: "That person already has access to this client." }, { status: 409 });
      }
      await db.from("org_members").upsert({ user_id: existingUser.id, org_id: targetOrg }, { onConflict: "user_id,org_id" });
      if (workspaceId && !existingUser.workspace_id) await db.from("users").update({ workspace_id: workspaceId }).eq("id", existingUser.id);

      const subject = `You've been added to Converge${org?.name ? ` — ${org.name}` : ""}`;
      const text =
        `${me.full_name || "A teammate"} added you to ${org?.name || "a client"} on Converge.\n\n` +
        `You can now access it with your existing account. Sign in here: ${loginUrl}\n\n` +
        `Use the client switcher at the top of the left menu to move between the clients you have access to.`;
      const html = renderEmail({
        origin,
        title: "You've been added to a client",
        paragraphs: [
          `${me.full_name || "A teammate"} added you to ${org?.name || "a client"} on Converge.`,
          "You can now access it with your existing account. Use the client switcher at the top of the left menu to move between the clients you have access to.",
        ],
        button: { text: "Sign in to Converge", url: loginUrl },
      });
      let emailed = false;
      try { emailed = (await sendEmail([cleanEmail], subject, text, html)).ok; } catch { emailed = false; }
      return NextResponse.json({ ok: true, added: true, emailed });
    }

    const res = await createAccount(db, {
      email: cleanEmail, fullName: fullNameIn, appRole, orgId: targetOrg, workspaceId, department: dept,
      inviterName: me.full_name || "A teammate", placeName, origin,
    });
    if (!res.ok) return NextResponse.json({ error: res.error }, { status: res.status });
    return NextResponse.json({ ok: true, emailed: res.emailed, tempPassword: res.tempPassword });
  } catch (e: any) {
    return NextResponse.json({ error: e?.message }, { status: 500 });
  }
}

// Deactivate a member (there are no pending token invites in this model).
export async function DELETE(request: Request) {
  try {
    const sc = await createSessionClient();
    const { data: { user } } = await sc.auth.getUser();
    if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
    const { id } = await request.json();
    if (!id) return NextResponse.json({ error: "Missing id" }, { status: 400 });
    const db = admin();
    const { data: me } = await db.from("users").select("org_id, is_platform_owner").eq("id", user.id).single();
    if (!(await getActor(db, user.id)).isSuper) return NextResponse.json({ error: "Only an admin can deactivate users" }, { status: 403 });
    let q = db.from("users").update({ is_active: false }).eq("id", id);
    if (!me?.is_platform_owner) {
      const ws = await resolveWorkspace(db, user.id);
      q = (ws.workspaceId ? q.eq("workspace_id", ws.workspaceId) : q.eq("org_id", me?.org_id)).eq("is_platform_owner", false);
    }
    const { error } = await q;
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    return NextResponse.json({ ok: true });
  } catch (e: any) {
    return NextResponse.json({ error: e?.message }, { status: 500 });
  }
}
