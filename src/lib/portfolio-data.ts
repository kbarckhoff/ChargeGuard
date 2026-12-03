// Server-side loader for the Portfolio home: every client the user can open,
// each with its newest engagement and a progress stage. Pass a service-role client.
import { resolveActiveOrg, listAccessibleOrgs } from "./active-org";
import { listEngagements, pickEngagement } from "./active-engagement";
import { normalizeTier, stageFor, TIERS, periodLabel } from "./greg-model";
import { FACILITY_TYPES, normalizeFacility, type FacilityType } from "./rule-catalog";
import { loadFindings, openItemsFor, weightsFrom, overridesFrom } from "./engagement-data";
import { buildOpportunity } from "./opportunity";

export interface PortfolioClient {
  id: string;
  name: string;
  type: string;
  facility: FacilityType;
  auditId: string | null;
  tierName: string | null;
  engagementLabel: string | null;
  period: string | null;
  stage: number;
  stageLabel: string;
  setupIncomplete: boolean;
  findings: number;
  workbooksOut: number;
  /** Net recurring per year, expected case: the same figure as the Summary headline. null = no run yet. */
  netRecurring: number | null;
  /** Setup questions still blocking rules (the Summary's open items). */
  openItems: number;
  lastActivity: string | null;
}

export interface AttentionItem { orgId: string; client: string; text: string; action: "start" | "setup" | "findings"; auditId: string | null }
export interface Analyst { id: string; name: string }

export interface PortfolioData {
  clients: PortfolioClient[];
  kpis: { inProgress: number; workbooksOut: number; netRecurring: number | null; openItems: number };
  attention: AttentionItem[];
  activeOrgId: string | null;
  isOwner: boolean;
  analysts: Analyst[];
}

const count = async (db: any, table: string, auditId: string) =>
  (await db.from(table).select("id", { count: "exact", head: true }).eq("audit_id", auditId)).count || 0;

export async function loadPortfolio(db: any, userId: string): Promise<PortfolioData> {
  const ra = await resolveActiveOrg(db, userId);
  const { orgId: activeOrgId, isWsAdmin, workspaceId } = ra;
  // Clients in the active workspace: all of them for owners and workspace Admins.
  const orgs = await listAccessibleOrgs(db, userId, ra);
  const ids = orgs.map((o) => o.id);
  const { data: settingsRows } = ids.length
    ? await db.from("organizations").select("id, settings").in("id", ids)
    : { data: [] };
  const settingsById: Record<string, any> = {};
  for (const r of settingsRows || []) settingsById[r.id] = r.settings || {};

  const clients: PortfolioClient[] = await Promise.all(orgs.map(async (o) => {
    const list = await listEngagements(db, o.id);
    const a = pickEngagement(list);
    const fac = normalizeFacility(a?.facility_type || settingsById[o.id]?.facility_type);
    const facility = FACILITY_TYPES.find((f) => f.value === fac)?.label || "";
    if (!a) {
      return { id: o.id, name: o.name, type: facility, facility: fac, auditId: null, tierName: null, engagementLabel: null, period: null,
        stage: 0, stageLabel: "No engagement yet", setupIncomplete: false, findings: 0, workbooksOut: 0, netRecurring: null, openItems: 0, lastActivity: null };
    }
    const [chargeItems, claims, findings, wb] = await Promise.all([
      count(db, "charge_items", a.id),
      count(db, "claims_extract", a.id),
      count(db, "findings", a.id),
      db.from("workbooks").select("id", { count: "exact", head: true }).eq("audit_id", a.id).eq("status", "sent"),
    ]);
    const workbooksOut = wb?.error ? 0 : wb?.count || 0;
    const hasData = chargeItems + claims > 0;
    const { stage, label } = stageFor({ status: a.status, hasData, findings, workbooksOut });
    // Same figures as the Summary page: the opportunity model over the findings,
    // with this client's confidence weights and action overrides.
    const { data: meta } = await db.from("audits").select("metadata").eq("id", a.id).maybeSingle();
    const openItems = openItemsFor({ metadata: meta?.metadata }).length;
    let netRecurring: number | null = null;
    if (findings > 0) {
      const { rows } = await loadFindings(db, a.id);
      netRecurring = buildOpportunity(rows as any, { weights: weightsFrom(settingsById[o.id] || {}), overrides: overridesFrom({ metadata: meta?.metadata }) }).netRecurring;
    }
    return {
      id: o.id, name: o.name, type: facility, facility: fac, auditId: a.id,
      tierName: TIERS[normalizeTier(a.tier)].name, engagementLabel: a.engagement_label || "Phase 0",
      period: a.data_period_start || a.data_period_end ? periodLabel(a.data_period_start, a.data_period_end) : null,
      stage, stageLabel: label, setupIncomplete: !hasData, findings, workbooksOut, netRecurring, openItems,
      lastActivity: a.updated_at || a.created_at,
    };
  }));

  const attention: AttentionItem[] = [];
  for (const c of clients) {
    if (!c.auditId) attention.push({ orgId: c.id, client: c.name, text: "No engagement started yet. Start one.", action: "start", auditId: null });
    else if (c.stage < 5 && c.setupIncomplete) attention.push({ orgId: c.id, client: c.name, text: "Setup not finished: no CDM or claims loaded yet", action: "setup", auditId: c.auditId });
    else if (c.stage === 3) attention.push({ orgId: c.id, client: c.name, text: `${c.findings.toLocaleString()} findings ready to review`, action: "findings", auditId: c.auditId });
  }

  let analysts: Analyst[] = [];
  if (isWsAdmin) {
    let { data: users, error: uErr } = await db.from("users").select("id, full_name, email, org_id, app_role, is_platform_owner, is_active, workspace_id");
    if (uErr) ({ data: users } = await db.from("users").select("id, full_name, email, org_id, app_role, is_platform_owner, is_active"));
    const productOrgs = new Set(ids);
    analysts = (users || [])
      .filter((u: any) => u.is_active !== false && (u.is_platform_owner || u.app_role === "analyst" || u.app_role === "super_user"))
      .filter((u: any) => u.is_platform_owner || (workspaceId ? u.workspace_id === workspaceId : productOrgs.has(u.org_id)))
      .map((u: any) => ({ id: u.id, name: u.full_name || u.email }))
      .sort((x: Analyst, y: Analyst) => x.name.localeCompare(y.name));
  }

  return {
    clients,
    kpis: {
      inProgress: clients.filter((c) => c.auditId && c.stage > 0 && c.stage < 5).length,
      workbooksOut: clients.reduce((s, c) => s + c.workbooksOut, 0),
      netRecurring: clients.some((c) => c.netRecurring != null) ? clients.reduce((s, c) => s + (c.netRecurring || 0), 0) : null,
      openItems: clients.reduce((s, c) => s + c.openItems, 0),
    },
    attention,
    activeOrgId,
    isOwner: isWsAdmin,
    analysts,
  };
}
