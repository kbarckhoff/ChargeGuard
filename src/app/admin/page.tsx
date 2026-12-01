import { createAdminClient } from "@/lib/supabase/admin";
import { PRODUCT } from "@/lib/product";
import { AdminAnalysts, type AnalystRow } from "@/components/engagement/AdminAnalysts";

// Reads the database on every request (never prerendered at build time).
export const dynamic = "force-dynamic";

// Admin: the people who can work in Converge (CDM analysts). Hospitals never
// get logins; clients are added and managed on Portfolio. Owner-only (layout).
// The old Hospitals tab is gone from the UI; /admin/[id] stays in the repo.
export default async function AdminPage() {
  const db = createAdminClient();
  const { data: orgs } = await db.from("organizations").select("id, name").eq("product", PRODUCT).order("name");
  const orgIds = (orgs || []).map((o: any) => o.id as string);
  const orgName = new Map<string, string>((orgs || []).map((o: any) => [o.id, o.name]));

  const { data: users } = await db.from("users").select("id, full_name, email, app_role, is_platform_owner, is_active, org_id").order("full_name");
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
    if (!u.is_platform_owner && clients.size === 0) continue; // not part of this product
    rows.push({
      id: u.id, name: u.full_name || "", email: u.email || "",
      role: u.is_platform_owner || u.app_role === "super_user" ? "Admin" : "CDM analyst",
      owner: !!u.is_platform_owner, active: u.is_active !== false,
      clientIds: [...clients].filter((id) => orgName.has(id)),
      homeOrg: u.org_id || null,
      lastSignIn: lastLogin[u.id] || null,
    });
  }

  return <AdminAnalysts rows={rows} clients={(orgs || []).map((o: any) => ({ id: o.id, name: o.name }))} />;
}
