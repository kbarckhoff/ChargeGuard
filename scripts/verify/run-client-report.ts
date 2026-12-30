// Client report + correction list: client filter, priority numbering, departments, dollar types, next steps.
import { buildClientReport, buildCorrectionListXlsx, generalAction, type ReportFinding } from "@/lib/client-report";
import { anchorIndex } from "@/lib/claim-anchor";
import { buildClientReportDocx } from "@/lib/client-report-docx";
import { thresholdsFrom } from "@/lib/rule-thresholds";

let pass = 0, fail = 0;
const ok = (c: boolean, m: string) => { if (c) pass++; else fail++; console.log(`${c ? "PASS" : "FAIL"}  ${m}`); };

const F = (o: Partial<ReportFinding>): ReportFinding => ({ rule_id: "HY-2", category: "Coding", register_id: null, title: "T", description: "D", recommendation: "Fix it.", charge_item_id: "i1", charge_code: "100", severity: "medium", level: "compliance", client_status: "included", dollar_basis: "count only", gross_scope: null, financial_impact: null, ...o });
const items = [
  { id: "i1", procedure_number: "100", hcpcs_cpt_code: "J1670", department: "Pharmacy" },
  { id: "i2", procedure_number: "200", hcpcs_cpt_code: "71045", department: "Radiology" },
  { id: "i3", procedure_number: "300", hcpcs_cpt_code: "80053", department: "Lab" },
  { id: "i4", procedure_number: "400", hcpcs_cpt_code: "80048", department: "Lab" },
];

(async () => {
  const fs: ReportFinding[] = [
    F({ rule_id: "HY-12", register_id: "HY-12", charge_item_id: "i1", dollar_basis: "estimated", gross_scope: 5000, title: "Drug priced below the Medicare ASP payment limit - 100" }),
    F({ rule_id: "DN-1", register_id: "DN-1", charge_item_id: null, charge_code: null, dollar_basis: "proven", gross_scope: 800 }),
    F({ rule_id: "HY-2", register_id: "HY-2", charge_item_id: "i2", level: "gate", severity: "high" }),
    F({ rule_id: "HY-9", register_id: "HY-9", charge_item_id: "i3", severity: "low" }),
    F({ rule_id: "HY-9", register_id: "HY-9", charge_item_id: "i4", severity: "low" }),
    F({ rule_id: "HY-9", register_id: "HY-9", charge_item_id: "i2", client_status: "internal_only" }),
    F({ rule_id: "HY-2", register_id: "HY-2", charge_item_id: "i3", client_status: "excluded", level: "gate" }),
  ];
  const rep = buildClientReport({ findings: fs, items, clientName: "Test Hospital", date: "2026-12-28" });
  ok(rep.clientFindings === 5 && rep.internalFindings === 1 && rep.excludedFindings === 1, "internal and excluded findings stay out of the client report");
  ok(rep.groups[0].key === "HY-12" && rep.groups[0].priority === 1 && rep.groups[1].key === "DN-1", "dollar groups rank first, by dollars");
  ok(rep.groups[2].key === "HY-2" && rep.groups[3].key === "HY-9", "no-dollar groups rank by billing risk (gate before compliance)");
  ok(rep.rows.every((r, i, a) => i === 0 || a[i - 1].priority <= r.priority), "correction rows are ordered by priority");
  const dn = rep.rows.find((r) => r.group.startsWith("Denial rate"))!;
  ok(dn.department === "Claims (no chargemaster line)" && dn.dollarType === "Proven" && dn.amount === 800, "claims finding: own department bucket, proven dollars");
  ok(rep.rows.find((r) => r.priority === 1)!.department === "Pharmacy" && rep.rows.find((r) => r.priority === 1)!.procedureCode === "J1670", "department and procedure code come from the CDM line");
  ok(rep.rows.filter((r) => r.group === rep.groups[3].name).every((r) => r.dollarType === "Count only" && r.amount == null), "count-only findings carry no amount");
  const lab = rep.departments.find((d) => d.department === "Lab")!;
  ok(lab.codes === 2 && lab.cdmLines === 2 && lab.share === 1, "department share = flagged codes / CDM lines");
  ok(rep.proven === 800 && rep.estimated === 5000, "proven and estimated dollars are kept apart");
  ok(rep.nextSteps.find((s) => s.proposed)!.key === "annual", "few findings and little dollars: annual review proposed");
  const big = buildClientReport({ findings: fs, items, thresholds: thresholdsFrom({ nextStepMateriality: 1 }) });
  ok(big.nextSteps.find((s) => s.proposed)!.key === "remediation", "pricing holds most of the dollars: remediation proposed (consultant thresholds)");
  const diag = buildClientReport({ findings: fs, items, thresholds: thresholdsFrom({ nextStepMateriality: 1, nextStepPricingShare: 0.99 }), claimsMissing: true });
  ok(diag.nextSteps.find((s) => s.proposed)!.key === "diagnostic", "claims history missing: full diagnostic proposed");
  ok(/50% of the chargemaster review fee/.test(rep.feeCredit) && /12 months/.test(rep.feeCredit), "fee credit text uses the settings (50%, 12 months)");
  ok(/25%.*6 months/.test(buildClientReport({ findings: fs, items, thresholds: thresholdsFrom({ feeCreditShare: 0.25, feeCreditMonths: 6 }) }).feeCredit), "fee credit share and window are adjustable");
  ok(generalAction("Work the root cause behind CARC 4 for 73560 and prevent recurrence; rework the affected claims.") === "Work the root cause behind each denial reason and code and prevent recurrence; rework the affected claims.", "group action drops one claim's denial reason and code");
  ok(generalAction("Reprice the drug above its acquisition cost.") === "Reprice the drug above its acquisition cost.", "generic actions are left alone");
  // Ties between CDM lines for one code go to the lowest charge code, whatever order the lines were read in.
  const A = { id: "a", procedure_number: "8000002143", hcpcs_cpt_code: "99284", revenue_code: "0981", gross_charge: 221, department: "Ambulatory" };
  const B = { id: "b", procedure_number: "7020000009", hcpcs_cpt_code: "99284", revenue_code: "0450", gross_charge: 840, department: "Emergency Room" };
  ok(anchorIndex([A, B]).get("99284")!.id === "b" && anchorIndex([B, A]).get("99284")!.id === "b", "line choice does not depend on read order (no claims)");
  const cl = [{ hcpcs: "99284", rev_code: "0300", billed_amount: 1, units: 1 }];
  ok(anchorIndex([A, B], cl).get("99284")!.id === "b" && anchorIndex([B, A], [...cl]).get("99284")!.id === "b", "line choice does not depend on read order (claims match neither)");
  // Department: the Department column by default; the GL prefix only when the client turns it on; none = not available.
  const gl = [{ charge_prefix: "3000", cdm_department: "Lab (GL)" }];
  const blank = buildClientReport({ findings: [F({ rule_id: "HY-2", register_id: "HY-2", charge_item_id: "z1" })], items: [{ id: "z1", procedure_number: "300099", hcpcs_cpt_code: "", department: "" }] });
  ok(blank.rows[0].department === "Department not available", "a line with no department shows Department not available");
  const off = buildClientReport({ findings: fs, items, glRows: gl });
  const on = buildClientReport({ findings: fs, items, glRows: gl, thresholds: thresholdsFrom({ departmentFromPrefix: true, chargePrefixLength: 1 }) });
  ok(off.rows.some((r) => r.department === "Lab") && !off.rows.some((r) => r.department === "Lab (GL)"), "prefix department is off by default (Department column used)");
  ok(on.rows.some((r) => r.department === "Lab (GL)"), "prefix department used when the client turns it on");
  // Denial next step: share of dollars (default 25%) or of findings, not a department count.
  const den = buildClientReport({ findings: [F({ rule_id: "DN-1", register_id: "DN-1", charge_item_id: null, dollar_basis: "proven", gross_scope: 900 }), F({ rule_id: "HY-12", register_id: "HY-12", dollar_basis: "estimated", gross_scope: 100 })], items, thresholds: thresholdsFrom({ nextStepMateriality: 1 }) });
  ok(den.nextSteps.find((s) => s.key === "diagnostic")!.applies && /90% of the counted dollars/.test(den.nextSteps.find((s) => s.key === "diagnostic")!.because), "denials over 25% of the dollars: full diagnostic applies");
  // Count each claim line once: the same two claim lines flagged by a proven denial group and an estimated capture group.
  const sl = { refs: [{ src: "claims", claim_id: "C1", line: "1" }, { src: "claims", claim_id: "C2", line: "1" }], total: 2, unit: "claims", lines: 2 };
  const twice = buildClientReport({ items, findings: [
    F({ rule_id: "DN-1", register_id: "DN-1", charge_item_id: null, dollar_basis: "proven", gross_scope: 1000, source_lines: sl }),
    F({ rule_id: "NT-1", register_id: "NT-1", charge_item_id: "i1", dollar_basis: "estimated", gross_scope: 400, source_lines: sl }),
    F({ rule_id: "HY-12", register_id: "HY-12", charge_item_id: "i1", dollar_basis: "estimated", gross_scope: 50 }),
  ], claimBilled: new Map([["C1|1", 500], ["C2|1", 500]]) });
  ok(twice.proven === 1000 && twice.estimated === 50 && Math.round(twice.overlapDollars) === 400, "a claim line flagged by two groups counts once in the totals (proven kept)");
  ok(twice.groups.find((g) => g.key === "NT-1")!.dollars === 400, "group tables keep each group's own dollars");
  const trunc = buildClientReport({ items, findings: [
    F({ rule_id: "DN-1", register_id: "DN-1", charge_item_id: null, dollar_basis: "proven", gross_scope: 1000, source_lines: { ...sl, lines: 40 } }),
    F({ rule_id: "NT-1", register_id: "NT-1", charge_item_id: "i1", dollar_basis: "estimated", gross_scope: 400, source_lines: sl }),
  ] });
  ok(trunc.proven + trunc.estimated === 1400, "a finding with an incomplete line list counts in full (no guessing)");
  // Beyond the 25 refs shown: the full key list still lets the line count once.
  const many = Array.from({ length: 60 }, (_, i) => `C${i}|1`);
  const wide = buildClientReport({ items, findings: [
    F({ rule_id: "DN-1", register_id: "DN-1", charge_item_id: null, dollar_basis: "proven", gross_scope: 6000, source_lines: { refs: sl.refs, total: 60, unit: "claims", lines: 60, keys: many } }),
    F({ rule_id: "NT-1", register_id: "NT-1", charge_item_id: "i1", dollar_basis: "estimated", gross_scope: 3000, source_lines: { refs: sl.refs, total: 60, unit: "claims", lines: 60, keys: many } }),
  ] });
  ok(wide.proven === 6000 && wide.estimated === 0, "findings with more lines than the shown refs still count each line once (full key list)");
  // Second full-diagnostic trigger: a rule that could not run for lack of claims history.
  const hist = buildClientReport({ findings: fs, items, thresholds: thresholdsFrom({ nextStepMateriality: 1 }), blockedForClaims: [{ rule: "CC-10", what: "Procedure follow-on charges: baseline needed. The follow-on rate is compared with the facility's own history" }, { rule: "X3", what: "Surgery level distribution: awaiting an APC assignment reference" }] });
  const dg = hist.nextSteps.find((s) => s.key === "diagnostic")!;
  ok(dg.applies && /CC-10/.test(dg.because) && !/X3/.test(dg.because), "a rule blocked for lack of claims history triggers the full diagnostic (reference blocks do not)");
  // Dec 29 next-step rules: materiality line, proven denial dollars, compliance tiers.
  const small2 = [F({ rule_id: "HY-12", register_id: "HY-12", dollar_basis: "estimated", gross_scope: 5000 })];
  const ns = (r: ReturnType<typeof buildClientReport>, k: string) => r.nextSteps.find((s) => s.key === k)!;
  const jw = buildClientReport({ items, findings: [...small2, F({ rule_id: "JW-1", register_id: "JW-1" })] });
  ok(ns(jw, "remediation").applies && ns(jw, "remediation").proposed && !ns(jw, "annual").applies && /billing-rule/.test(ns(jw, "remediation").because), "an open billing-rule compliance finding: remediation applies whatever the dollars, annual does not");
  ok(jw.billingRuleGroups.length === 1 && jw.billingRuleGroups[0].key === "JW-1", "billing-rule groups are listed");
  const hk = buildClientReport({ items, findings: [...small2, F({ rule_id: "#12", register_id: "#12" })] });
  ok(ns(hk, "annual").proposed && !ns(hk, "remediation").applies, "housekeeping findings do not change the next step");
  const moved = buildClientReport({ items, findings: [...small2, F({ rule_id: "JW-1", register_id: "JW-1" })], thresholds: thresholdsFrom({ complianceTiers: { "JW-1": "housekeeping", "#12": "housekeeping" } }) });
  ok(ns(moved, "annual").proposed, "a client setting can move a rule to another tier (no rebuild)");
  ok(JSON.stringify(thresholdsFrom({ complianceTiers: { "JW-1": "housekeeping", "#12": "housekeeping", "X1": "bogus" } }).complianceTiers) === JSON.stringify({ "JW-1": "housekeeping" }), "tier settings keep only rules moved from the default");
  const under = buildClientReport({ items, findings: [F({ rule_id: "HY-12", register_id: "HY-12", dollar_basis: "estimated", gross_scope: 90000 })] });
  ok(!ns(under, "remediation").applies && ns(under, "annual").proposed, "pricing share met but under the $100,000 materiality line: no remediation, annual review");
  const over = buildClientReport({ items, findings: [F({ rule_id: "HY-12", register_id: "HY-12", dollar_basis: "estimated", gross_scope: 150000 })] });
  ok(ns(over, "remediation").proposed && !ns(over, "annual").applies, "pricing and charge capture at or above $100,000 and 50%: remediation");
  const pd = buildClientReport({ items, findings: [F({ rule_id: "HY-12", register_id: "HY-12", dollar_basis: "estimated", gross_scope: 900000 }), F({ rule_id: "DN-1", register_id: "DN-1", charge_item_id: null, dollar_basis: "proven", gross_scope: 120000 })] });
  ok(ns(pd, "diagnostic").applies && /Proven denial dollars are \$120,000/.test(ns(pd, "diagnostic").because), "proven denial dollars of $100,000 or more trigger the full diagnostic (share under 25%)");
  const blk = buildClientReport({ items, findings: small2, blockedForClaims: [{ rule: "CC-10", what: "baseline needed from the facility's own history" }] });
  ok(!ns(blk, "annual").applies && ns(blk, "diagnostic").proposed, "a blocked check rules out the annual review");
  const docx = await buildClientReportDocx(rep);
  const xlsx = await buildCorrectionListXlsx(rep);
  ok(docx.length > 5000 && xlsx.length > 5000, "Word report and Excel correction list build");
  console.log(`PASS ${pass}   FAIL ${fail}`);
  if (fail) process.exit(1);
})();
