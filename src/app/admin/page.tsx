import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import { resolveWorkspace } from "@/lib/workspace";
import { PRODUCT } from "@/lib/product";
import { AdminAnalysts, type AnalystRow } from "@/components/engagement/AdminAnalysts";

// Reads the database on every request (never prerendered at build time).
export const dynamic = "force-dynamic";

// Admin: the people who can work in Converge (CDM analysts). Hospitals never
// get logins; clients are added and managed on Portfolio. Owner-only (layout).
// The old Hospitals tab is gone from the UI; /admin/[id] stays in the repo.
export default async function AdminPage() {
  const db = createAdminClient();
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  // Scoped to the active workspace: its clients and its people. Platform owners
  // also see each other; workspace Admins don't see platform owners.
  const ws = await resolveWorkspace(db, user!.id);
  let oq = db.from("organizations").select("id, name").eq("product", PRODUCT);
  if (ws.workspaceId) oq = oq.eq("workspace_id", ws.workspaceId);
  const { data: orgs } = await oq.order("name");
  const orgIds = (orgs || []).map((o: any) => o.id as string);
  const orgName = new Map<string, string>((orgs || []).map((o: any) => [o.id, o.name]));

  let { data: users, error: uErr }: { data: any[] | null; error: any } = await db.from("users").select("id, full_name, email, app_role, is_platform_owner, is_active, org_id, workspace_id").order("full_name");
  if (uErr) ({ data: users } = await db.from("users").select("id, full_name, email, app_role, is_platform_owner, is_active, org_id").order("full_name"));
  const { data: members } = orgIds.length ? await db.from("org_members").select("user_id, org_id").in("org_id", orgIds) : { data: [] as any[] };
  const access = new Map<string, Set<string>>();
  for (const m of members || []) {
    const s = access.get(m.user_id) || new Set<string>();
    s.add(m.org_id); access.set(m.user_id, s);
  }

  const lastLogin: Record<string, string> = {};
  try {
    for (let page = 1; page <= 25; page += 1) {
      const { data: al } = await db.auth.admin.listUsers({ page, perPage: 200 });
      const list = al?.users || [];
      for (const au of list) if (au.last_sign_in_at) lastLogin[au.id] = au.last_sign_in_at;
      if (list.length < 200) break;
    }
  } catch { /* best effort: column shows "Never signed in" */ }

  const rows: AnalystRow[] = [];
  for (const u of (users || []) as any[]) {
    const clients = new Set<string>(access.get(u.id) || []);
    if (u.org_id && orgName.has(u.org_id)) clients.add(u.org_id);
    if (u.is_platform_owner) { if (!ws.isPlatformOwner) continue; }
    else if (ws.workspaceId) { if (u.workspace_id !== ws.workspaceId) continue; }
    else if (clients.size === 0) continue; // not part of this product
    rows.push({
      id: u.id, name: u.full_name || "", email: u.email || "",
      role: u.is_platform_owner || u.app_role === "super_user" ? "Admin" : "CDM analyst",
      owner: !!u.is_platform_owner, active: u.is_active !== false,
      clientIds: [...clients].filter((id) => orgName.has(id)),
      homeOrg: u.org_id || null,
      lastSignIn: lastLogin[u.id] || null,
    });
  }

  const wsName = ws.workspaces.find((w) => w.id === ws.workspaceId)?.name || null;
  return <AdminAnalysts rows={rows} clients={(orgs || []).map((o: any) => ({ id: o.id, name: o.name }))} workspaceName={wsName} />;
}
