// Rule library: a reference refresh re-opens a validated rule only when the rule
// itself changed (its definition, or the reference structure it relies on).
import { ruleSignature, changeReason, recheckRuleValidations, sigText, parseSig, refDepsFor, refSignatures } from "@/lib/rule-revalidation";

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, got?: unknown) => {
  if (ok) { pass++; console.log("  PASS  " + name); }
  else { fail++; console.log("  FAIL  " + name + (got === undefined ? "" : "  got=" + JSON.stringify(got).slice(0, 400))); }
};

// Minimal Supabase-style fake: from().select().eq().not().order().range()/limit(), update().eq(), upsert(), maybeSingle().
class Q {
  private filters: [string, any][] = []; private patch: any = null; private single = false; private rng: [number, number] | null = null; private nn: string | null = null; private inF: [string, any[]] | null = null;
  constructor(private db: Fake, private table: string) {}
  select(_c?: string) { return this; }
  eq(k: string, v: any) { this.filters.push([k, v]); return this; }
  is(k: string, v: any) { this.filters.push([k, v]); return this; }
  in(k: string, vs: any[]) { this.inF = [k, vs]; return this; }
  not(k: string) { this.nn = k; return this; }
  order() { return this; }
  limit() { return this; }
  range(a: number, b: number) { this.rng = [a, b]; return this; }
  maybeSingle() { this.single = true; return this; }
  update(p: any) { this.patch = p; return this; }
  upsert(row: any) { const t = this.db.t[this.table] ||= []; const i = t.findIndex((r) => r.key === row.key); if (i >= 0) t[i] = row; else t.push(row); return Promise.resolve({ data: null, error: null }); }
  then(res: any, rej?: any) {
    try {
      const rows = (this.db.t[this.table] || []).filter((r) => this.filters.every(([k, v]) => (r[k] ?? null) === v) && (!this.nn || r[this.nn] != null) && (!this.inF || this.inF[1].includes(r[this.inF[0]])));
      if (this.patch) { rows.forEach((r) => Object.assign(r, this.patch)); return Promise.resolve({ data: rows, error: null }).then(res, rej); }
      let out = rows;
      if (this.rng) out = rows.slice(this.rng[0], this.rng[1] + 1);
      return Promise.resolve({ data: this.single ? out[0] ?? null : out, error: null }).then(res, rej);
    } catch (e) { return Promise.reject(e).then(res, rej); }
  }
}
class Fake {
  t: Record<string, any[]> = {}; rpcCalls = 0;
  from(table: string) { return new Q(this, table); }
  rpc(_fn: string, a: { tbl: string; col: string }) {
    this.rpcCalls++;
    const vals = [...new Set((this.t[a.tbl] || []).map((r) => r[a.col]).filter((v) => v != null).map(String))];
    return Promise.resolve({ data: vals.map((v) => ({ ref_distinct_values: v })), error: null });
  }
}

(async () => {
  console.log("\n(1) Signatures");
  const sigsQ4 = { si: "A,B,C,J1,N,Q1,S,T", ncci_mod: "0,1,9" };
  const s5 = ruleSignature("#5", sigsQ4);
  check("#5 (conditional packaging) relies on the status indicators", refDepsFor("#5").includes("si") && s5.refs.si === sigsQ4.si);
  check("#20 (retired codes) relies on no reference structure", refDepsFor("#20").length === 0 && Object.keys(ruleSignature("#20", sigsQ4).refs).length === 0);
  check("an engine check id signs the same as its register rule", ruleSignature("12", sigsQ4).def === ruleSignature("#20", sigsQ4).def);
  check("same rule, same references: no re-check", changeReason(s5, ruleSignature("#5", sigsQ4)) === null);
  const sigsNewSI = { ...sigsQ4, si: "A,B,C,J1,N,Q1,S,T,K1" };
  const why = changeReason(s5, ruleSignature("#5", sigsNewSI));
  check("a new status indicator re-opens an SI rule and names it", !!why && /status indicators/.test(why!) && /new: K1/.test(why!), why);
  check("a new status indicator does not touch a rule that doesn't use it", changeReason(ruleSignature("#20", sigsQ4), ruleSignature("#20", sigsNewSI)) === null);
  check("a changed definition re-opens the rule", /definition changed/.test(changeReason({ ...s5, def: "old" }, s5) || ""));
  check("signature round-trips through text", sigText(parseSig(sigText(s5))!) === sigText(s5));

  console.log("\n(2) Re-check against the library");
  const db = new Fake();
  db.t.reference_load_jobs = [{ key: "rule_ref_signatures", state: { sigs: sigsQ4, at: "2026-10-02T00:00:00Z" } }];
  db.t.cms_reference_sources = [{ key: "addendum_b", last_refreshed: "2026-10-01T00:00:00Z" }, { key: "ncci_ptp", last_refreshed: "2026-10-01T00:00:00Z" }];
  db.t.rule_sources = [
    { rule_id: "#5", workspace_id: "W", status: "validated", validated_sig: sigText(ruleSignature("#5", sigsQ4)) },
    { rule_id: "#20", workspace_id: "W", status: "validated", validated_sig: sigText(ruleSignature("#20", sigsQ4)) },
    { rule_id: "#11", workspace_id: "W", status: "validated", validated_sig: null },
    { rule_id: "#14", workspace_id: "W", status: "not_started", validated_sig: null },
  ];
  // Quarterly refresh with prices and codes changed but the same status indicators: nothing re-opens.
  const r1 = await recheckRuleValidations(db, { workspaceId: "W" });
  check("same reference structure: no validated rule re-opens", r1.reopened.length === 0 && db.t.rule_sources.filter((r) => r.status === "validated").length === 3, r1);
  check("a rule validated before signatures existed gets a baseline and stays validated", r1.baselined === 1 && !!db.t.rule_sources.find((r) => r.rule_id === "#11").validated_sig);
  // CMS adds a status indicator: only the SI rules re-open.
  const r2 = await recheckRuleValidations(db, { workspaceId: "W", sigs: sigsNewSI });
  const st = Object.fromEntries(db.t.rule_sources.map((r) => [r.rule_id, r.status]));
  check("a new status indicator re-opens only the SI rules (#5, #11), not #20", st["#5"] === "not_validated" && st["#11"] === "not_validated" && st["#20"] === "validated" && r2.reopened.length === 2, st);
  check("the re-opened rule says why", /K1/.test(db.t.rule_sources.find((r) => r.rule_id === "#5").recheck_reason || ""));
  check("not-started rules are never touched", st["#14"] === "not_started");


  console.log("\n(3) Edge cases");
  // A rule validated before NCCI was loaded stored "" for the modifier indicators: loading NCCI later must not re-open it.
  const blank = { ...ruleSignature("#35", sigsQ4), refs: { ncci_mod: "" } };
  check("a reference not loaded at validation never re-opens the rule when it loads", changeReason(blank, ruleSignature("#35", sigsQ4)) === null);
  // Rows with no workspace only update themselves.
  const db2 = new Fake();
  db2.t.reference_load_jobs = [{ key: "rule_ref_signatures", state: { sigs: sigsQ4, at: "2026-10-02T00:00:00Z" } }];
  db2.t.cms_reference_sources = [];
  db2.t.rule_sources = [
    { rule_id: "#5", workspace_id: null, status: "validated", validated_sig: sigText(ruleSignature("#5", sigsQ4)) },
    { rule_id: "#5", workspace_id: "OTHER", status: "validated", validated_sig: sigText(ruleSignature("#5", sigsNewSI)) },
  ];
  await recheckRuleValidations(db2, { sigs: sigsNewSI });
  check("re-opening a row with no workspace leaves other workspaces' rows alone", db2.t.rule_sources[0].status === "not_validated" && db2.t.rule_sources[1].status === "validated", db2.t.rule_sources);
  // A load after the cached signatures were made forces a recompute (manual load or GitHub Action).
  const db3 = new Fake();
  db3.t.reference_load_jobs = [{ key: "rule_ref_signatures", state: { sigs: sigsQ4, at: "2026-10-02T00:00:00Z" } }];
  db3.t.cms_reference_sources = [{ key: "addendum_b", last_refreshed: "2026-11-01T00:00:00Z" }];
  db3.t.cms_reference = ["A", "B", "K1"].map((si) => ({ si }));
  db3.t.ncci_ptp = [{ modifier_indicator: "0" }, { modifier_indicator: "1" }];
  const sigs3 = await refSignatures(db3);
  check("signatures recompute when Addendum B loaded after the cache", sigs3.si === "A,B,K1" && sigs3.ncci_mod === "0,1" && db3.rpcCalls === 2, sigs3);
  db3.rpcCalls = 0;
  await refSignatures(db3);
  check("and stay cached until the next load", db3.rpcCalls === 0);

  console.log(`\n--------------------------------------------------------\nPASS ${pass}   FAIL ${fail}\n--------------------------------------------------------`);
  if (fail) process.exitCode = 1;
})();
