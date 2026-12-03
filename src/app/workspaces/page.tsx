import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import { PRODUCT } from "@/lib/product";
import { resolveWorkspace } from "@/lib/workspace";
import { WorkspacesView, type WorkspaceRow, type ClientRow } from "@/components/engagement/WorkspacesView";

export const dynamic = "force-dynamic";

// Workspaces (platform owners): one per Converge customer, each with its own
// clients, people and Rule library. Owner-only (layout).
export default async function WorkspacesPage() {
  const db = createAdminClient();
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  const ws = await resolveWorkspace(db, user!.id);
  if (!ws.enabled) return <WorkspacesView rows={[]} clients={[]} activeId={null} migrationMissing />;

  const { data: orgs } = await db.from("organizations").select("id, name, workspace_id").eq("product", PRODUCT).order("name");
  const { data: users } = await db.from("users").select("id, workspace_id, app_role, is_active, is_platform_owner, full_name, email");
  const rows: WorkspaceRow[] = ws.workspaces.map((w) => {
    const people = (users || []).filter((u: any) => u.workspace_id === w.id && !u.is_platform_owner && u.is_active !== false);
    return {
      id: w.id, name: w.name,
      clients: (orgs || []).filter((o: any) => o.workspace_id === w.id).length,
      people: people.length,
      admins: people.filter((u: any) => u.app_role === "super_user").map((u: any) => u.full_name || u.email),
    };
  });
  const clients: ClientRow[] = (orgs || []).map((o: any) => ({ id: o.id, name: o.name, workspaceId: o.workspace_id || null }));
  return <WorkspacesView rows={rows} clients={clients} activeId={ws.workspaceId} migrationMissing={false} />;
}
