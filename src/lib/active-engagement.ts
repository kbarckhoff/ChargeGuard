// Active engagement (audit) resolution for the client workspace.
// An engagement is an `audits` row. The selected one is carried in `?auditId=`;
// it is honored only when it belongs to the active org. Otherwise the org's
// newest non-archived audit is used. Pass a service-role (admin) client.

export const ENGAGEMENT_COLUMNS =
  "id, name, status, tier, engagement_label, data_period_start, data_period_end, facility_type, created_at, updated_at";

export interface EngagementRow {
  id: string;
  name: string | null;
  status: string | null;
  tier: string | null;
  engagement_label: string | null;
  data_period_start: string | null;
  data_period_end: string | null;
  facility_type: string | null;
  created_at: string;
  updated_at: string | null;
}

/** All engagements for an org, newest first. */
export async function listEngagements(admin: any, orgId: string | null): Promise<EngagementRow[]> {
  if (!orgId) return [];
  const q = (cols: string) => admin.from("audits").select(cols).eq("org_id", orgId).order("created_at", { ascending: false });
  const { data, error } = await q(ENGAGEMENT_COLUMNS);
  if (!error) return (data as EngagementRow[]) || [];
  // Before supabase-greg-model-migration.sql runs, the new columns are missing.
  const { data: base } = await q("id, name, status, facility_type, created_at, updated_at");
  return ((base as any[]) || []).map((a) => ({ tier: null, engagement_label: null, data_period_start: null, data_period_end: null, ...a }));
}

/** Pure picker: the requested id if it is in the list, else the newest non-archived one. */
export function pickEngagement<T extends { id: string; status?: string | null }>(list: T[], wantedId?: string | null): T | null {
  if (wantedId) {
    const hit = list.find((a) => a.id === wantedId);
    if (hit) return hit;
  }
  return list.find((a) => a.status !== "archived") ?? null;
}

/** Resolve the active engagement for an org from an optional ?auditId. */
export async function resolveActiveEngagement(admin: any, orgId: string | null, wantedId?: string | null): Promise<EngagementRow | null> {
  return pickEngagement(await listEngagements(admin, orgId), wantedId);
}
