import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { createClient as createSessionClient } from "@/lib/supabase/server";
import { runReferenceRules, runDeviceCrosswalkRules, runCodingUpdateRules, runPriceTransparencyRules, runMultiplierRules, runFormularyRules, runBenchmarkRules, runModifierRules, runInternalPricingRules, runRvuRules } from "@/lib/cdm-reference-rules";
import { runClaimsRules } from "@/lib/claims-rules";
import { runChargeCapturePairRules, runChargeCaptureBatch2Rules, runDenialRules, runPricingVsPaidRules, runProcedureFollowOnRules, runAdminFamilyRules, runPayerSpecificRules, runEdDxCompanionRules } from "@/lib/converge-rules";
import { runItemMasterRules } from "@/lib/item-master-rules";
import { runPtpUnbundlingRules, runMueRules } from "@/lib/ncci-rules";
import { loadRelevantPtp } from "@/lib/ncci";
import { runPeerCompetitorRules } from "@/lib/peer-rules";
import { isAuditLocked } from "@/lib/audit-lock";
import { getReference, normalizeHcpcs, loadReferenceFromDb } from "@/lib/cms-reference";
import { loadDeptMaps, isStructuralCategory } from "@/lib/departments";
import { changeFieldForCategory, AWAITING_SYNC_STATUSES } from "@/lib/change-log";
import { resolveActiveOrg } from "@/lib/active-org";
import { runRules } from "@/lib/structural-rules";
import { disabledRuleIdsForFacility, normalizeFacility } from "@/lib/rule-catalog";
import {
  normalizeTier, engineRuleRunsInTier, TIERS, routeFinding, reportTabFor, levelFor, condense,
  netFor, realizationKeyFor, gregRefFor, clientText, isMissingColumnError, type Tier,
} from "@/lib/greg-model";
import { blockedRulesFor, blockedEngineIds, type BlockedRule } from "@/lib/setup-questions";
import { CARRY_SELECT, carryKey, indexPrevious, inheritFields, hadClientWork, type CarryRow } from "@/lib/finding-carry";

export const maxDuration = 60;

// ─── Types ───────────────────────────────────────────────────

interface RuleResult {
  title: string;
  description: string;
  severity: "critical" | "high" | "medium" | "low" | "info";
  category: string;
  financial_impact?: number;
  recommendation: string;
  charge_item_id: string;
  rule_id: string;
}

// ─── Reference Data from the reference CDM Review Tool ─────────────

// Revenue codes that REQUIRE a CPT/HCPCS code on outpatient claims

// ─── API Route ───────────────────────────────────────────────

export async function POST(request: Request) {
  let guardAuditId: string | null = null;
  try {
    const supabaseAdmin = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!,
      { auth: { autoRefreshToken: false, persistSession: false } }
    );

    const sessionClient = await createSessionClient();
    const { data: { user } } = await sessionClient.auth.getUser();
    if (!user) {
      return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
    }

    const { orgId: __org } = await resolveActiveOrg(supabaseAdmin, user.id);
    const userData = __org ? { org_id: __org } : null;
    if (!userData) {
      return NextResponse.json({ error: "User not found" }, { status: 404 });
    }

    const { auditId } = await request.json();
    if (!auditId) {
      return NextResponse.json({ error: "Missing auditId" }, { status: 400 });
    }
    // The engagement must belong to the user's active client.
    {
      const { data: own } = await supabaseAdmin.from("audits").select("org_id").eq("id", auditId).maybeSingle();
      if (!own || (own as any).org_id !== userData.org_id) {
        return NextResponse.json({ error: "Engagement not found for this client" }, { status: 404 });
      }
    }
    guardAuditId = auditId;
    if (await isAuditLocked(supabaseAdmin, auditId)) {
      return NextResponse.json({ error: "This quarter is completed (locked). Reopen it to run a scan." }, { status: 409 });
    }

    // Concurrency guard: two overlapping scans (e.g. an auto-scan racing a manual
    // one, or a double-click) each delete-then-insert and end up doubling the
    // findings. Refuse to start if another scan began in the last 5 minutes.
    {
      const { data: aRow } = await supabaseAdmin.from("audits").select("metadata").eq("id", auditId).single();
      const meta = ((aRow?.metadata as any) || {}) as Record<string, any>;
      const startedAt = meta.scan_started_at ? Date.parse(meta.scan_started_at) : 0;
      if (startedAt && Date.now() - startedAt < 5 * 60 * 1000) {
        return NextResponse.json({ error: "A scan is already running for this review. Please wait for it to finish." }, { status: 409 });
      }
      await supabaseAdmin.from("audits").update({ metadata: { ...meta, scan_started_at: new Date().toISOString() } }).eq("id", auditId);
    }
    const releaseGuard = async () => {
      try {
        const { data: g } = await supabaseAdmin.from("audits").select("metadata").eq("id", auditId).single();
        const m = ((g?.metadata as any) || {}) as Record<string, any>;
        delete m.scan_started_at;
        await supabaseAdmin.from("audits").update({ metadata: m }).eq("id", auditId);
      } catch { /* the guard auto-expires after 5 min regardless */ }
    };

    // Engagement tier and setup answers (Greg's model). Before the migration runs
    // there is no tier column, so the engagement runs as Full Diagnostic.
    const { data: engRow } = await supabaseAdmin.from("audits").select("*").eq("id", auditId).single();
    const tier: Tier = normalizeTier((engRow as any)?.tier);
    const setupFacts = (((engRow as any)?.metadata || {}) as any).setup_facts || {};

    // Fetch ALL charge items (paginated)
    let allItems: any[] = [];
    let offset = 0;
    const PAGE_SIZE = 1000; // Supabase/PostgREST caps responses at 1000 rows; page in 1000s so all items are scanned

    while (true) {
      const { data, error } = await supabaseAdmin
        .from("charge_items")
        .select("id, procedure_number, charge_description, hcpcs_cpt_code, revenue_code, gross_charge, department, modifier_1, modifier_2, modifier_3, is_active, ndc_code")
        .eq("audit_id", auditId)
        .range(offset, offset + PAGE_SIZE - 1);

      if (error) {
        console.error("Fetch error:", JSON.stringify(error));
        return NextResponse.json({ error: "Failed to fetch charge items" }, { status: 500 });
      }

      if (!data || data.length === 0) break;
      allItems = allItems.concat(data);
      if (data.length < PAGE_SIZE) break;
      offset += PAGE_SIZE;
    }

    // Rapid runs on the claims extract alone, so a missing CDM is fine there; the
    // check for "nothing loaded" happens once the claims extract is read below.
    if (allItems.length === 0 && tier !== "rapid") {
      await releaseGuard();
      return NextResponse.json({ error: `No CDM loaded. ${TIERS[tier].name} needs the CDM; load it on the Imports step.` }, { status: 404 });
    }

    // Load R&U + formulary (by charge code) for the formulary rules, if present.
    const usageByCode = new Map<string, any>();
    const formularyByCode = new Map<string, any>();
    for (let off = 0; ; off += 1000) {
      const { data } = await supabaseAdmin.from("charge_usage").select("charge_code, units, gross, modifier").eq("audit_id", auditId).range(off, off + 999);
      if (!data || data.length === 0) break;
      for (const u of data) if (u.charge_code) usageByCode.set(String(u.charge_code), u);
      if (data.length < 1000) break;
    }
    for (let off = 0; ; off += 1000) {
      const { data } = await supabaseAdmin.from("charge_formulary").select("charge_code, status, ndc, drug_name, pkg_amt, pkg_unit").eq("audit_id", auditId).range(off, off + 999);
      if (!data || data.length === 0) break;
      for (const f of data) if (f.charge_code) formularyByCode.set(String(f.charge_code), f);
      if (data.length < 1000) break;
    }
    // Charge codes on the formulary — excluded from peer/benchmark pricing since
    // formularies differ across like facilities and aren't comparable.
    const formularyCodes = new Set<string>(formularyByCode.keys());

    // Load imported 837 claim lines (if any) for the Phase-2 claims rules.
    const claimLines: any[] = [];
    for (let off = 0; ; off += 1000) {
      const { data } = await supabaseAdmin.from("claim_lines").select("claim_id, rev_code, hcpcs, mod1, mod2, mod3, mod4, units, line_charge, service_date, dx_primary").eq("audit_id", auditId).range(off, off + 999);
      if (!data || data.length === 0) break;
      claimLines.push(...data);
      if (data.length < 1000) break;
    }

    // Load the de-identified claims extract + item master (Converge inputs) for
    // the Converge rule batch (charge-capture companions, denials, pricing-vs-paid,
    // item-master reconciliation).
    const claimsExtract: any[] = [];
    for (let off = 0; ; off += 1000) {
      const { data } = await supabaseAdmin.from("claims_extract").select("claim_id, hcpcs, rev_code, units, mod1, mod2, mod3, mod4, dx_code, billed_amount, allowed_amount, paid_amount, denial_code, payer").eq("audit_id", auditId).range(off, off + 999);
      if (!data || data.length === 0) break;
      claimsExtract.push(...data);
      if (data.length < 1000) break;
    }
    if (allItems.length === 0 && claimsExtract.length === 0) {
      await releaseGuard();
      return NextResponse.json({ error: "No claims extract loaded. Rapid Assessment needs the claims extract; load it on the Imports step." }, { status: 404 });
    }
    // Rapid with no CDM: the claims-extract rules attach findings to a CDM line by
    // HCPCS. Give them one stand-in line per billed code so they still report;
    // those findings are stored with no CDM line ("Not tied to a CDM line").
    const SYNTH = "claims:";
    const ccItems: any[] = allItems.length ? allItems : (() => {
      const seen = new Map<string, any>();
      for (const r of claimsExtract) {
        const h = normalizeHcpcs(String(r.hcpcs ?? ""));
        if (h && !seen.has(h)) seen.set(h, { id: SYNTH + h, procedure_number: null, charge_description: null, hcpcs_cpt_code: h, revenue_code: r.rev_code || null, gross_charge: null });
      }
      return [...seen.values()];
    })();
    // NCCI PTP edits relevant to the codes billed on this review (bounded fetch).
    const claimCodes = new Set<string>();
    for (const r of claimsExtract) if (r.hcpcs) claimCodes.add(String(r.hcpcs));
    const ptpMap = claimsExtract.length ? await loadRelevantPtp(supabaseAdmin, claimCodes) : new Map();
    const itemMaster: any[] = [];
    for (let off = 0; ; off += 1000) {
      const { data } = await supabaseAdmin.from("item_master").select("item_number, description, hcpcs, rev_code, c_code, is_device, charge_code, is_active").eq("audit_id", auditId).range(off, off + 999);
      if (!data || data.length === 0) break;
      itemMaster.push(...data);
      if (data.length < 1000) break;
    }

    // Load competitor peer prices (if any) for the named-competitor benchmark.
    const peerRows: any[] = [];
    for (let off = 0; ; off += 1000) {
      const { data } = await supabaseAdmin.from("peer_prices").select("hcpcs, gross_charge, competitor").eq("audit_id", auditId).range(off, off + 999);
      if (!data || data.length === 0) break;
      peerRows.push(...data);
      if (data.length < 1000) break;
    }

    // Optional: benchmark against the client's own state if the audit records one;
    // otherwise the peer-pricing rule falls back to the national average.
    // select("*") avoids a hard error if the state column doesn't exist yet.
    let auditState: string | null = null;
    // Rules the client deactivated on the Intake page (empty = all active).
    const disabledRules = new Set<string>();
    // Review date drives effective-date awareness: a code not yet effective by the
    // review date should not be flagged. Low-volume threshold drives RVU analysis.
    let reviewDate: Date = new Date();
    let lowVolumeThreshold = 10;
    try {
      const { data: auditRow } = await supabaseAdmin.from("audits").select("*").eq("id", auditId).single();
      const raw = (auditRow?.state || auditRow?.hospital_state || auditRow?.state_code || "") as string;
      if (raw) auditState = String(raw).trim().toUpperCase().slice(0, 2);
      const dr = auditRow?.disabled_rules;
      if (Array.isArray(dr)) for (const r of dr) disabledRules.add(String(r));
      const md = (auditRow?.metadata || {}) as any;
      // review_period holds an ISO date (e.g. "2026-03-15"); fall back to start_date.
      const rp = String(md.review_period || "").trim();
      const parsed = rp ? new Date(rp) : (auditRow?.start_date ? new Date(auditRow.start_date) : null);
      if (parsed && !isNaN(parsed.getTime())) reviewDate = parsed;
      const lvt = Number(md.low_volume_threshold);
      if (Number.isFinite(lvt) && lvt >= 0) lowVolumeThreshold = lvt;
      // Facility-type scoping: a professional-fee practice or behavioral-health
      // program doesn't run the hospital OPPS rules. Add every catalog rule that
      // doesn't apply to this facility to the disabled set, so only the applicable
      // rules produce findings. Universal/engine-only rules are never in this list.
      const ft = normalizeFacility(auditRow?.facility_type);
      for (const id of disabledRuleIdsForFacility(ft)) disabledRules.add(id);
    } catch { /* national fallback */ }

    // Load the live CMS reference set from the DB (falls back to bundled JSON),
    // so the automatic quarterly refresh takes effect for every scan.
    await loadReferenceFromDb(supabaseAdmin);

    // Run all rules: self-contained structural rules + CMS reference-driven rules
    const ruleResultsAll = [
      ...runRules(allItems),
      ...runReferenceRules(allItems, usageByCode),
      ...runDeviceCrosswalkRules(allItems),
      ...runCodingUpdateRules(allItems, usageByCode),
      ...runPriceTransparencyRules(allItems),
      ...runMultiplierRules(allItems),
      ...runFormularyRules(allItems, formularyByCode, usageByCode),
      ...runModifierRules(allItems, usageByCode),
      ...runInternalPricingRules(allItems),
      ...runRvuRules(allItems, usageByCode, lowVolumeThreshold),
      ...runBenchmarkRules(allItems, auditState, formularyCodes),
      ...runClaimsRules(allItems, claimLines),
      ...runPeerCompetitorRules(allItems, peerRows, formularyCodes),
      // Converge batch 1 — rules that use the new de-identified inputs.
      ...runChargeCapturePairRules(ccItems, claimsExtract),
      ...runChargeCaptureBatch2Rules(ccItems, claimsExtract),
      // Charge-capture batch 3 — Greg CC-10..CC-13 (follow-on rate, admin family, payer-specific, ED dx companions).
      ...runProcedureFollowOnRules(ccItems, claimsExtract),
      ...runAdminFamilyRules(ccItems, claimsExtract),
      ...runPayerSpecificRules(ccItems, claimsExtract),
      ...runEdDxCompanionRules(ccItems, claimsExtract),
      ...runDenialRules(ccItems, claimsExtract),
      ...runPricingVsPaidRules(allItems, claimsExtract),
      ...runItemMasterRules(allItems, itemMaster),
      // Converge batch 2 — NCCI PTP unbundling + MUE unit caps (reference-driven).
      ...runPtpUnbundlingRules(ccItems, claimsExtract, ptpMap),
      ...runMueRules(ccItems, claimsExtract),
    ];
    // Effective-date awareness: skip findings for CDM lines whose code/line is not
    // yet effective by the review date (e.g. a code effective 1/1/2026 in a 2025
    // review). The effective date, when present, comes through the CDM in raw_data.
    const effDateOf = (item: any): Date | null => {
      const rd = (item?.raw_data || {}) as Record<string, any>;
      for (const k of Object.keys(rd)) {
        if (/eff|effective|start/i.test(k)) {
          const v = String(rd[k] ?? "").trim();
          if (!v) continue;
          const d = new Date(v);
          if (!isNaN(d.getTime())) return d;
        }
      }
      return null;
    };
    const notYetEffective = new Set<string>();
    for (const it of allItems) {
      const d = effDateOf(it);
      if (d && d.getTime() > reviewDate.getTime()) notYetEffective.add(it.id);
    }

    // Setup-fact gates (Greg): a rule whose required setup answer is missing
    // produces no finding; it is recorded on audits.metadata.blocked_rules.
    const isActiveRule = (id: string) => engineRuleRunsInTier(id, tier) && !disabledRules.has(id);
    const blockedRules: BlockedRule[] = blockedRulesFor(setupFacts, tier, isActiveRule);
    const blockedIds = blockedEngineIds(blockedRules);

    // Drop findings the client deactivated, rules outside this tier, rules blocked
    // on a setup answer, and any line not yet effective this year.
    const ruleResults = ruleResultsAll.filter(
      (r) => !disabledRules.has(r.rule_id)
        && engineRuleRunsInTier(r.rule_id, tier)
        && !blockedIds.has(r.rule_id)
        // Denial findings carry the CARC in the id (DEN.<carc>); the catalog toggle is the bare "DEN".
        && !(r.rule_id.startsWith("DEN.") && disabledRules.has("DEN"))
        && !(r.charge_item_id && notYetEffective.has(r.charge_item_id))
    );

    // Get phases for mapping
    const { data: phases } = await supabaseAdmin
      .from("audit_phases")
      .select("id, phase_number")
      .eq("audit_id", auditId);

    const phaseMap: Record<string, string> = {};
    for (const p of phases || []) {
      phaseMap[p.phase_number] = p.id;
    }

    function ruleToPhase(ruleId: string): string | null {
      const prefix = ruleId.split(".")[0];
      const map: Record<string, number> = {
        "1": 1, "S": 1, "2": 2, "3": 3, "6": 6, "R": 1, "A": 1, "L": 1,
        // reference-driven rules
        "8": 3, "15": 3, "12": 1, "10": 6, "U": 6, "637": 2, "2c": 1,
        "SIA": 6, "2b": 2, "NC": 3, "M": 1, "PT": 6, "7": 2, "INF": 2, "NDC": 2, "UOM": 2, "PBU": 2, "MK": 6,
        "BM": 6,
        // Phase-2 claims (837) rules
        "C25": 2, "C59": 2, "CNIC": 2, "CUNIT": 2,
        // Named-competitor peer pricing
        "PC": 6,
        // RVU / low-volume analysis
        "RVU": 6,
        // Converge batch 1 (new intake fields)
        "CC": 3, "CC2": 3, "DEN": 2, "PVP": 6, "IM": 1,
        // Converge batch 2 (NCCI)
        "NCCI": 2,
      };
      const phaseNum = map[prefix];
      return phaseNum ? phaseMap[phaseNum] || null : null;
    }

    // Client work on this engagement's current findings (status, exclusion,
    // question, answer, hospital note, edited wording). Read it before the delete
    // so each re-found finding keeps it. Before the Greg-model migration the
    // columns don't exist; then there is nothing to keep.
    const prevRows: CarryRow[] = [];
    let prevReadFailed = false;
    for (let off = 0; ; off += 1000) {
      const { data, error } = await supabaseAdmin.from("findings").select(CARRY_SELECT).eq("audit_id", auditId).order("id").range(off, off + 999);
      if (error) {
        if (!isMissingColumnError(error)) { prevReadFailed = true; console.error("[scan] previous findings not read:", error.message); }
        break;
      }
      if (!data || !data.length) break;
      prevRows.push(...(data as unknown as CarryRow[]));
      if (data.length < 1000) break;
    }
    // Never wipe client work we could not read.
    if (prevReadFailed) {
      await releaseGuard();
      return NextResponse.json({ error: "Could not read the current findings, so the run was stopped to keep the client's work. Try again." }, { status: 500 });
    }
    const prevByKey = indexPrevious(prevRows);

    // Clear previous scan findings for this audit before re-inserting.
    // (Delete ALL for the audit — the prior `.like("title","%-%")` filter missed
    // findings whose titles have no hyphen, e.g. Multi Rev Code / New Codes, so
    // they accumulated as duplicates on every re-scan.)
    await supabaseAdmin
      .from("findings")
      .delete()
      .eq("audit_id", auditId);

    // Auto-route each finding to a department: structural/coding issues ->
    // Revenue Cycle/HIM; everything else by the line's UB-04 revenue code; no
    // match -> Unassigned. Reviewers can override later.
    const { idByCode, deptIdByPrefix } = await loadDeptMaps(supabaseAdmin, userData.org_id);
    const revByItem: Record<string, string> = {};
    for (const it of allItems) revByItem[it.id] = it.revenue_code || "";
    const deptFor = (category: string, chargeItemId: string | null): string | null => {
      if (isStructuralCategory(category)) return idByCode["revenue_cycle"] || idByCode["unassigned"] || null;
      const d = (chargeItemId ? revByItem[chargeItemId] || "" : "").replace(/\D/g, "");
      const r4 = d ? (d.length >= 4 ? d.slice(0, 4) : d.padStart(4, "0")) : "";
      const p3 = r4.slice(0, 3);
      return (p3 && deptIdByPrefix[p3]) || idByCode["unassigned"] || null;
    };

    // Carry-forward: a finding rejected-with-reason in a prior run becomes a
    // standing exception (keyed to the CDM line + category). Auto-carry it here
    // unless the charge changed materially (> ~1%), in which case re-surface it
    // as open with a note so a stale acceptance can't hide a new problem.
    const procByItem: Record<string, string> = {};
    const hcpcsByItem: Record<string, string> = {};
    const chargeByItem: Record<string, number | null> = {};
    for (const it of allItems) {
      procByItem[it.id] = (it.procedure_number || "").toString().trim();
      hcpcsByItem[it.id] = (it.hcpcs_cpt_code || "").toString().trim();
      chargeByItem[it.id] = it.gross_charge ?? null;
    }
    const { data: exRows } = await supabaseAdmin
      .from("finding_exceptions")
      .select("id, line_key, category, reason, snapshot_charge, disposition, status, updated_at")
      .eq("org_id", userData.org_id);
    // Active exceptions (Denied / N/A) are carried forward; the disposition map
    // (any status, most recent) drives tiering of every finding on this run.
    const exByKey: Record<string, { id: string; reason: string | null; snapshot_charge: number | null; disposition: string | null }> = {};
    const dispByKey: Record<string, { disposition: string | null; updated_at: string | null }> = {};
    for (const e of exRows || []) {
      const key = `${(e as any).line_key}||${(e as any).category}`;
      if ((e as any).status === "active") exByKey[key] = e as any;
      const prev = dispByKey[key];
      const ts = (e as any).updated_at || null;
      if (!prev || (ts && (!prev.updated_at || ts > prev.updated_at))) {
        dispByKey[key] = { disposition: (e as any).disposition || null, updated_at: ts };
      }
    }
    const seenExceptionIds = new Set<string>();

    // Tier: 1 new · 2 previously accepted · 3 previously denied · 4 previously N/A.
    const tierFor = (r: RuleResult): number => {
      const lineKey = (r.charge_item_id ? (procByItem[r.charge_item_id] || hcpcsByItem[r.charge_item_id]) : "") || "";
      if (!lineKey || !r.category) return 1;
      const d = dispByKey[`${lineKey}||${r.category}`]?.disposition;
      if (d === "accepted") return 2;
      if (d === "rejected") return 3;
      if (d === "na") return 4;
      return 1;
    };

    // Lagging EHR: a finding re-found on this fresh upload that matches a change
    // already accepted + exported in a prior run (and not yet in the EHR) is
    // shown read-only under "Pending EHR Sync" instead of asked to Accept again.
    const { data: clRows } = await supabaseAdmin
      .from("cdm_change_log")
      .select("line_key, field, updated_at")
      .eq("org_id", userData.org_id)
      .in("status", AWAITING_SYNC_STATUSES as unknown as string[]);
    const laggingByKey: Record<string, { updated_at: string | null }> = {};
    for (const c of clRows || []) laggingByKey[`${(c as any).line_key}||${(c as any).field}`] = { updated_at: (c as any).updated_at };
    const laggingFor = (r: RuleResult) => {
      const lineKey = (r.charge_item_id ? (procByItem[r.charge_item_id] || hcpcsByItem[r.charge_item_id]) : "") || "";
      if (!lineKey || !r.category) return null;
      const hit = laggingByKey[`${lineKey}||${changeFieldForCategory(r.category)}`];
      if (!hit) return null;
      const when = hit.updated_at ? new Date(hit.updated_at).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" }) : "a prior review";
      return { note: `Approved ${when}; awaiting EHR implementation.` };
    };

    const carryFor = (r: RuleResult) => {
      const lineKey = (r.charge_item_id ? (procByItem[r.charge_item_id] || hcpcsByItem[r.charge_item_id]) : "") || "";
      if (!lineKey || !r.category) return null;
      const ex = exByKey[`${lineKey}||${r.category}`];
      if (!ex) return null;
      seenExceptionIds.add(ex.id);
      const disp = ex.disposition === "na" ? "na" : "rejected";
      const nowCharge = r.charge_item_id ? chargeByItem[r.charge_item_id] : null;
      const changed = disp === "rejected" && ex.snapshot_charge != null && nowCharge != null &&
        Math.abs(nowCharge - ex.snapshot_charge) / Math.max(Math.abs(ex.snapshot_charge), 1) > 0.01;
      const reason = ex.reason ? `"${ex.reason}"` : "no reason recorded";
      if (changed) {
        return {
          status: "open", is_carried: false,
          note: null as string | null,
          descAppend: ` [Previously denied (${reason}), but the charge changed from $${Number(ex.snapshot_charge).toFixed(2)} to $${Number(nowCharge).toFixed(2)} — please re-review.]`,
        };
      }
      const label = disp === "na" ? "N/A" : "denied";
      return {
        status: disp, is_carried: true,
        note: ex.reason ? `Carried from a prior review — ${ex.reason}` : `Carried from a prior review (${label}).`,
        descAppend: "",
      };
    };

    // ── Greg's model: client-facing fields ──
    // Per-client routing overrides and realization rates (organizations.settings).
    const { data: orgRow } = await supabaseAdmin.from("organizations").select("settings").eq("id", userData.org_id).maybeSingle();
    const orgSettings = (((orgRow as any)?.settings) || {}) as Record<string, any>;
    const routing = (orgSettings.routing || null) as Record<string, string> | null;
    const rates = (orgSettings.realization_rates || null) as Record<string, number> | null;

    // Rule-to-Source map: a rule that is not validated stays internal only. While
    // the map is empty (or the table doesn't exist yet) validation isn't applied.
    let validatedFor: ((ruleId: string) => boolean) | null = null;
    {
      const { data: rs, error: rsErr } = await supabaseAdmin.from("rule_sources").select("rule_id, status");
      if (!rsErr && rs && rs.length) {
        const st = new Map<string, string>((rs as any[]).map((x) => [String(x.rule_id), String(x.status)]));
        validatedFor = (id: string) => {
          if (st.get(id) === "validated") return true;
          const ref = gregRefFor(id, null);
          return !!ref && st.get(ref) === "validated";
        };
      } else if (rsErr) {
        console.warn("[scan] rule_sources not readable; validation not applied:", rsErr.message);
      }
    }

    // Carry forward exclusions: a finding excluded on a prior engagement for this
    // client stays excluded when the same rule fires on the same charge code and
    // the line is unchanged (same price, HCPCS and revenue code).
    const normRev = (v: any) => { const d = String(v ?? "").replace(/\D/g, ""); return d ? d.padStart(4, "0") : ""; };
    const normCode = (v: any) => String(v ?? "").trim().toUpperCase();
    const priorExcl = new Map<string, { reason: string | null; note: string | null; price: number | null; hcpcs: string; rev: string; at: string }>();
    try {
      const prior: any[] = [];
      for (let off = 0; ; off += 1000) {
        const { data, error } = await supabaseAdmin.from("findings")
          .select("audit_id, rule_id, charge_item_id, exclude_reason, exclude_note, created_at")
          .eq("org_id", userData.org_id).eq("client_status", "excluded").neq("audit_id", auditId)
          .range(off, off + 999);
        if (error) { if (!isMissingColumnError(error)) console.warn("[scan] prior exclusions not read:", error.message); break; }
        if (!data || !data.length) break;
        prior.push(...data);
        if (data.length < 1000) break;
      }
      const ids = [...new Set(prior.map((p) => p.charge_item_id).filter(Boolean))];
      const lines = new Map<string, any>();
      for (let i = 0; i < ids.length; i += 200) {
        const { data } = await supabaseAdmin.from("charge_items").select("id, procedure_number, hcpcs_cpt_code, revenue_code, gross_charge").in("id", ids.slice(i, i + 200));
        for (const l of data || []) lines.set((l as any).id, l);
      }
      for (const p of prior) {
        const l = lines.get(p.charge_item_id);
        const code = String(l?.procedure_number ?? "").trim();
        if (!l || !code || !p.rule_id) continue;
        const key = `${p.rule_id}||${code}`;
        const prev = priorExcl.get(key);
        if (prev && prev.at >= (p.created_at || "")) continue;
        priorExcl.set(key, { reason: p.exclude_reason || null, note: p.exclude_note || null, price: l.gross_charge == null ? null : Number(l.gross_charge), hcpcs: normCode(l.hcpcs_cpt_code), rev: normRev(l.revenue_code), at: p.created_at || "" });
      }
    } catch (e: any) { console.warn("[scan] prior exclusions skipped:", e?.message || e); }
    const itemById = new Map<string, any>(allItems.map((it) => [it.id, it]));
    const priorExclusionFor = (r: RuleResult) => {
      const it = r.charge_item_id ? itemById.get(r.charge_item_id) : null;
      const code = String(it?.procedure_number ?? "").trim();
      if (!it || !code) return null;
      const p = priorExcl.get(`${r.rule_id}||${code}`);
      if (!p) return null;
      const price = it.gross_charge == null ? null : Number(it.gross_charge);
      const samePrice = (p.price == null && price == null) || (p.price != null && price != null && Math.abs(p.price - price) < 0.005);
      if (!samePrice || p.hcpcs !== normCode(it.hcpcs_cpt_code) || p.rev !== normRev(it.revenue_code)) return null;
      return p;
    };

    const gregFields = (r: RuleResult) => {
      const realId = r.charge_item_id && !r.charge_item_id.startsWith(SYNTH) ? r.charge_item_id : null;
      const lineTied = !!realId;
      const amount = Number(r.financial_impact) || 0;
      const level = levelFor({ ruleId: r.rule_id, category: r.category, amount });
      const validated = validatedFor ? validatedFor(r.rule_id) : true;
      const excl = lineTied ? priorExclusionFor(r) : null;
      const gross = level === "$" && amount > 0 ? amount : null;
      const synthCode = r.charge_item_id?.startsWith(SYNTH) ? r.charge_item_id.slice(SYNTH.length) : "";
      return {
        rule_id: r.rule_id,
        report_tab: reportTabFor(r.rule_id, r.category, lineTied),
        owner_dept: routeFinding(r.rule_id, r.category, routing as any),
        level,
        client_status: excl ? "excluded" : condense({ level, validated }),
        exclude_reason: excl ? (excl.reason || "Excluded on a prior engagement") : null,
        exclude_note: excl ? (excl.note || "Carried from a prior engagement. The line is unchanged.") : null,
        gross_scope: gross,
        net_realizable: gross != null ? Math.round(netFor(gross, realizationKeyFor(r.rule_id, r.category), rates as any) * 100) / 100 : null,
        confidence: "Expected",
        cadence: "recurring",
        line_tied: lineTied,
        basis: lineTied ? null : synthCode ? `From the claims extract, code ${synthCode}. No CDM loaded for this engagement.` : "From the claims extract. Not tied to a single CDM line.",
        client_issue: clientText(r.title) || null,
        client_change: clientText(r.recommendation) || null,
      };
    };

    // Insert findings in batches. Precedence: a re-found approved change (lagging
    // EHR) takes over as read-only; else a prior rejection carries forward; else
    // it's a new open finding.
    let keptWork = 0;
    const findings = ruleResults.map((r) => {
      const lagging = laggingFor(r);
      const carry = lagging ? null : carryFor(r);
      const g = gregFields(r);
      const lineCode = g.line_tied ? String(itemById.get(r.charge_item_id!)?.procedure_number ?? "").trim() || null : null;
      const keyBase = { rule_id: r.rule_id, charge_item_id: g.line_tied ? r.charge_item_id : null, basis: g.basis, title: r.title };
      // Try the charge-code key first; fall back to the row-id key for findings saved before charge_code existed.
      const prev = prevByKey.get(carryKey({ ...keyBase, charge_code: lineCode }) || "") || prevByKey.get(carryKey(keyBase) || "");
      if (hadClientWork(prev)) keptWork++;
      return {
        ...g,
        ...inheritFields(g, prev),
        charge_code: lineCode,
        audit_id: auditId,
        phase_id: ruleToPhase(r.rule_id),
        org_id: userData.org_id,
        charge_item_id: r.charge_item_id && !r.charge_item_id.startsWith(SYNTH) ? r.charge_item_id : null,
        title: r.title,
        description: (r.description || "") + (carry?.descAppend || ""),
        severity: r.severity,
        status: lagging ? "accepted" : (carry?.status || "open"),
        category: r.category,
        financial_impact: r.financial_impact || null,
        recommendation: r.recommendation,
        owner_department_id: deptFor(r.category, r.charge_item_id),
        is_carried: carry?.is_carried || false,
        ehr_lagging: !!lagging,
        tier: tierFor(r),
        resolution_note: lagging ? lagging.note : (carry?.note || null),
        created_by: user.id,
      };
    });

    // Before supabase-greg-model-migration.sql runs, the client-facing columns
    // don't exist. Detect that on the first failed batch and fall back to the
    // pre-migration insert so the scan still works.
    const GREG_COLS = ["charge_code", "rule_id", "report_tab", "owner_dept", "level", "client_status", "exclude_reason", "exclude_note", "gross_scope", "net_realizable", "confidence", "cadence", "line_tied", "basis", "client_issue", "client_change", "question", "question_level", "suggested_answerer", "answer", "hospital_note"];
    const legacyRow = (f: Record<string, any>) => { const o = { ...f }; for (const k of GREG_COLS) delete o[k]; return o; };
    let legacyInsert = false;
    const BATCH_SIZE = 500;
    let inserted = 0;
    for (let i = 0; i < findings.length; i += BATCH_SIZE) {
      const batch = findings.slice(i, i + BATCH_SIZE);
      let { error } = await supabaseAdmin.from("findings").insert(legacyInsert ? batch.map(legacyRow) : batch);
      if (error && !legacyInsert && isMissingColumnError(error)) {
        legacyInsert = true;
        console.warn(`[scan] The findings table is missing the columns added by supabase-greg-model-migration.sql (${error.message}). Saving findings without rule_id, report_tab, owner_dept, client_status and the money fields. Run the migration to store them.`);
        ({ error } = await supabaseAdmin.from("findings").insert(batch.map(legacyRow)));
      }
      if (error) {
        console.error(`Finding insert error at ${i}:`, JSON.stringify(error));
      } else {
        inserted += batch.length;
      }
    }
    const tally = { included: 0, internal_only: 0, excluded: 0 };
    for (const f of findings) {
      if (f.client_status === "excluded") tally.excluded++;
      else if (f.client_status === "internal_only") tally.internal_only++;
      else tally.included++;
    }

    // Note which standing exceptions fired again this run.
    if (seenExceptionIds.size) {
      await supabaseAdmin
        .from("finding_exceptions")
        .update({ last_seen_audit_id: auditId, updated_at: new Date().toISOString() })
        .in("id", [...seenExceptionIds]);
    }

    // Update audit finding count
    const { count } = await supabaseAdmin
      .from("findings")
      .select("id", { count: "exact", head: true })
      .eq("audit_id", auditId);

    await supabaseAdmin
      .from("audits")
      .update({ total_findings: count || 0 })
      .eq("id", auditId);

    // Reference vintages this run used (recorded so the run can be reproduced).
    const references: Record<string, string | null> = {};
    try {
      const { data: refs } = await supabaseAdmin.from("cms_reference_sources").select("key, vintage");
      for (const r of (refs as any[]) || []) references[r.key] = r.vintage || null;
    } catch { /* optional */ }
    const lastRun = {
      at: new Date().toISOString(), tier, findings: inserted,
      included: legacyInsert ? null : tally.included, internal_only: legacyInsert ? null : tally.internal_only, excluded: legacyInsert ? null : tally.excluded,
      blocked: blockedRules.length, references,
    };

    // Record blocked rules + this run, and release the scan guard.
    try {
      const { data: aRow2 } = await supabaseAdmin.from("audits").select("metadata").eq("id", auditId).single();
      const meta2 = ((aRow2?.metadata as any) || {}) as Record<string, any>;
      delete meta2.scan_started_at;
      meta2.blocked_rules = blockedRules.map((b) => ({ rule: b.rule, what: b.what, question_id: b.question_id, owner: b.owner }));
      meta2.last_run = lastRun;
      await supabaseAdmin.from("audits").update({ metadata: meta2 }).eq("id", auditId);
    } catch { /* the guard auto-expires after 5 min regardless */ }

    // History (append-only; best effort until the migration has run).
    {
      const parts = [`${inserted.toLocaleString("en-US")} findings`];
      if (!legacyInsert) parts.push(`${tally.included.toLocaleString("en-US")} for the client, ${tally.internal_only.toLocaleString("en-US")} internal only${tally.excluded ? `, ${tally.excluded.toLocaleString("en-US")} excluded` : ""}${keptWork ? `, ${keptWork.toLocaleString("en-US")} kept their status, questions and answers from the previous run` : ""}`);
      const detail = `${TIERS[tier].name}. ${parts.join(": ")}. ${blockedRules.length ? `${blockedRules.length} rule${blockedRules.length === 1 ? "" : "s"} blocked, waiting on setup answers (${blockedRules.map((b) => b.rule).join(", ")}).` : "No rules blocked."}`;
      const { error: evErr } = await supabaseAdmin.from("engagement_events").insert({ audit_id: auditId, org_id: userData.org_id, actor: user.id, action: "Ran analysis", detail });
      if (evErr) console.warn("[scan] engagement_events not written:", evErr.message);
    }

    // Summary by rule
    const summary: Record<string, { count: number; severity: string }> = {};
    for (const r of ruleResults) {
      if (!summary[r.rule_id]) {
        summary[r.rule_id] = { count: 0, severity: r.severity };
      }
      summary[r.rule_id].count++;
    }

    return NextResponse.json({
      success: true,
      itemsScanned: allItems.length,
      findingsGenerated: inserted,
      totalFindings: count || 0,
      tier,
      included: legacyInsert ? null : tally.included,
      internal_only: legacyInsert ? null : tally.internal_only,
      excluded: legacyInsert ? null : tally.excluded,
      blocked: blockedRules.length,
      blockedRules,
      keptWork,
      legacyInsert,
      summary,
    });
  } catch (err: any) {
    console.error("Scan error:", err?.message || err);
    // Always release the scan guard on failure so a broken run can't block retries.
    try {
      if (guardAuditId) {
        const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { autoRefreshToken: false, persistSession: false } });
        const { data: aRow } = await db.from("audits").select("metadata").eq("id", guardAuditId).single();
        const m = ((aRow?.metadata as any) || {}) as Record<string, any>;
        delete m.scan_started_at;
        await db.from("audits").update({ metadata: m }).eq("id", guardAuditId);
      }
    } catch { /* flag auto-expires after 5 min anyway */ }
    return NextResponse.json({ error: "Scan failed", detail: err?.message }, { status: 500 });
  }
}
// engine: structural rules + CMS reference-driven rules (an expert consultant methodology)
