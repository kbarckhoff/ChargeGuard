import { cookies } from "next/headers";
import { PRODUCT } from "./product";

// Workspaces: one per Converge customer (an analyst or firm, for example Greg's
// practice). Each workspace has its own clients (organizations.workspace_id),
// its own people (users.workspace_id) and its own Rule library
// (rule_sources.workspace_id). Only platform owners create workspaces, and they
// can open any of them: the active one lives in this cookie. Everyone else is
// pinned to the workspace on their user row.
//
// Before supabase-workspaces-migration.sql runs, the workspaces table is missing:
// every helper then returns workspaceId null and the app behaves as before.

export const ACTIVE_WS_COOKIE = "cv_active_ws";

export interface Workspace { id: string; name: string }

export interface WorkspaceCtx {
  workspaceId: string | null;   // the workspace this request acts in
  isPlatformOwner: boolean;
  /** Platform owner, or an Admin (super_user) of this workspace. */
  isWsAdmin: boolean;
  /** Platform owners: every workspace. Others: just their own. */
  workspaces: Workspace[];
  /** false until the workspaces migration has run. */
  enabled: boolean;
}

export async function listWorkspaces(admin: any): Promise<{ list: Workspace[]; enabled: boolean }> {
  const { data, error } = await admin.from("workspaces").select("id, name").eq("product", PRODUCT).order("name");
  if (error) return { list: [], enabled: false };
  return { list: (data || []) as Workspace[], enabled: true };
}

/** The workspace a client (organization) belongs to; null before the migration. */
export async function workspaceIdForOrg(admin: any, orgId: string | null | undefined): Promise<string | null> {
  if (!orgId) return null;
  const { data, error } = await admin.from("organizations").select("workspace_id").eq("id", orgId).maybeSingle();
  if (error) return null;
  return (data as any)?.workspace_id ?? null;
}

export async function resolveWorkspace(admin: any, userId: string): Promise<WorkspaceCtx> {
  let { data: me, error } = await admin.from("users").select("is_platform_owner, app_role, workspace_id").eq("id", userId).maybeSingle();
  if (error) ({ data: me } = await admin.from("users").select("is_platform_owner, app_role").eq("id", userId).maybeSingle());
  const isPlatformOwner = !!me?.is_platform_owner;
  const { list, enabled } = await listWorkspaces(admin);
  if (!enabled) return { workspaceId: null, isPlatformOwner, isWsAdmin: isPlatformOwner, workspaces: [], enabled: false };

  if (isPlatformOwner) {
    const picked = (await cookies()).get(ACTIVE_WS_COOKIE)?.value || null;
    const own = (me as any)?.workspace_id || null;
    const workspaceId = (picked && list.some((w) => w.id === picked) ? picked : null)
      || (own && list.some((w) => w.id === own) ? own : null)
      || list[0]?.id || null;
    return { workspaceId, isPlatformOwner, isWsAdmin: true, workspaces: list, enabled };
  }
  const workspaceId = (me as any)?.workspace_id || null;
  return {
    workspaceId, isPlatformOwner, isWsAdmin: !!workspaceId && me?.app_role === "super_user",
    workspaces: list.filter((w) => w.id === workspaceId), enabled,
  };
}
