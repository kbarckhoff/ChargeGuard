/* Multi-analyst harness (wave 2).
 *
 *   - optimistic concurrency: a stale updated_at is rejected ("Changed by <name>
 *     at <time>"), a fresh one writes and bumps the token, a save that races in
 *     between the read and the write is rejected, and the write still works
 *     before the last_edited_by column exists
 *   - owner / Admin-only client settings: the gate, the route wiring and the
 *     read-only page
 *   - presence filtering (2-minute window, not me, one row per person)
 *   - re-run comparison shaping for Summary (counts, net change, table rows, links)
 *   - no user-visible "Greg" in src/ string literals or JSX text
 *
 * Compile: node node_modules/typescript/bin/tsc -p scripts/verify/tsconfig.json
 * Run:     cd .verify-dist && node -r ./_alias.js scripts/verify/run-multi-analyst.js
 */
import * as fs from "fs";
import * as path from "path";
import * as ts from "typescript";
import {
  tsKey, isStale, conflictMessage, guardedFindingUpdate, clientSettingsGate, canEditClientSettings,
  othersPresent, presenceText, diffHeadline, diffViewRows, findingHref, signedMoney, SETTINGS_READ_ONLY_NOTE,
} from "@/components/findings2/multi-analyst";
import { diffRuns, diffPage, type DiffRow } from "@/lib/run-diff";

let pass = 0, fail = 0;
const check = (name: string, cond: boolean, got?: any) => {
  if (cond) { pass++; if (process.env.VERBOSE) console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${got !== undefined ? "  got=" + JSON.stringify(got).slice(0, 500) : ""}`); }
};

// Repo root (works from .verify-dist/scripts/verify or scripts/verify).
const ROOT = (() => {
  let d = __dirname;
  for (let i = 0; i < 6; i++) { if (fs.existsSync(path.join(d, "package.json")) && fs.existsSync(path.join(d, "src"))) return d; d = path.dirname(d); }
  return process.cwd();
})();

// ── Minimal in-memory stand-in for the supabase-js builder ───────────────────
type Row = Record<string, any>;
class FakeDb {
  tables: Record<string, Row[]> = {};
  missingCols = new Set<string>();     // "table.col" that don't exist yet
  clock = 0;
  beforeUpdate: ((table: string) => void) | null = null;
  from(t: string) { return new Q(this, t); }
  /** Postgres-style microsecond timestamp, strictly increasing. */
  tick(): string { this.clock++; const base = Date.UTC(2026, 11, 1, 15, 42, 0); return new Date(base + this.clock * 1000).toISOString().replace("Z", "").replace(/\.(\d{3})$/, `.$1${String(this.clock % 1000).padStart(3, "0")}`) + "+00:00"; }
}
class Q {
  private mode: "select" | "update" = "select";
  private cols = "*";
  private filters: ((r: Row) => boolean)[] = [];
  private patch: Row | null = null;
  private returning = false;
  private single = false;
  private lim: number | null = null;
  constructor(private db: FakeDb, private t: string) {}
  select(cols = "*") { if (this.mode === "update") this.returning = true; this.cols = cols; return this; }
  update(p: Row) { this.mode = "update"; this.patch = p; return this; }
  eq(c: string, v: any) { this.filters.push((r) => (c === "updated_at" ? tsKey(r[c]) === tsKey(v) : r[c] === v)); return this; }
  neq(c: string, v: any) { this.filters.push((r) => r[c] !== v); return this; }
  in(c: string, vs: any[]) { this.filters.push((r) => vs.includes(r[c])); return this; }
  limit(n: number) { this.lim = n; return this; }
  maybeSingle() { this.single = true; return this; }
  private missing(cols: string[]) { return cols.find((c) => this.db.missingCols.has(`${this.t}.${c}`)); }
  private pick(r: Row) { if (this.cols.trim() === "*") return { ...r }; const o: Row = {}; for (const c of this.cols.split(",").map((s) => s.trim())) o[c] = r[c] ?? null; return o; }
  private run(): { data: any; error: any } {
    const rows = this.db.tables[this.t] || [];
    const colList = this.cols.trim() === "*" ? [] : this.cols.split(",").map((s) => s.trim());
    if (this.mode === "update") {
      const bad = this.missing([...Object.keys(this.patch || {}), ...colList]);
      if (bad) return { data: null, error: { code: "PGRST204", message: `Could not find the '${bad}' column of '${this.t}' in the schema cache` } };
      if (this.db.beforeUpdate) { const h = this.db.beforeUpdate; this.db.beforeUpdate = null; h(this.t); }
      const hit = rows.filter((r) => this.filters.every((f) => f(r)));
      for (const r of hit) { Object.assign(r, this.patch); if (this.t === "findings") r.updated_at = this.db.tick(); } // trigger
      return { data: this.returning ? hit.map((r) => this.pick(r)) : null, error: null };
    }
    const bad = this.missing(colList);
    if (bad) return { data: null, error: { code: "42703", message: `column ${this.t}.${bad} does not exist` } };
    let hit = rows.filter((r) => this.filters.every((f) => f(r))).map((r) => this.pick(r));
    if (this.lim != null) hit = hit.slice(0, this.lim);
    if (this.single) return { data: hit[0] || null, error: null };
    return { data: hit, error: null };
  }
  then(res: (v: any) => any, rej?: (e: any) => any) { try { return Promise.resolve(this.run()).then(res, rej); } catch (e) { return rej ? rej(e) : Promise.reject(e); } }
}

async function concurrency() {
  // Timestamp keys keep microseconds and ignore formatting differences.
  check("tsKey: same instant, different formatting", tsKey("2026-12-01T10:00:00.1234+00:00") === tsKey("2026-12-01 10:00:00.123400Z"));
  check("tsKey: offset normalized", tsKey("2026-12-01T05:00:00.5-05:00") === tsKey("2026-12-01T10:00:00.500000+00:00"));
  check("tsKey: microseconds distinguish", tsKey("2026-12-01T10:00:00.123456+00:00") !== tsKey("2026-12-01T10:00:00.123457+00:00"));
  check("isStale: no token means no check", isStale("2026-12-01T10:00:00+00:00", null) === false);
  check("isStale: equal is fresh", isStale("2026-12-01T10:00:00.1+00:00", "2026-12-01T10:00:00.100000Z") === false);
  check("isStale: different is stale", isStale("2026-12-01T10:00:01+00:00", "2026-12-01T10:00:00+00:00") === true);
  const msg = conflictMessage("Alice Analyst", "2026-12-01T15:42:07.000001+00:00");
  check("conflict message names the editor and time", /^Changed by Alice Analyst at 12\/01\/2026 15:42 UTC\./.test(msg), msg);
  check("conflict message without a name", conflictMessage(null, null).startsWith("Changed by another analyst at"), conflictMessage(null, null));

  const db = new FakeDb();
  db.tables.users = [{ id: "u-alice", full_name: "Alice Analyst" }, { id: "u-bob", full_name: "Bob Reviewer" }];
  const t0 = db.tick();
  db.tables.findings = [{ id: "f1", audit_id: "a1", client_status: "included", updated_at: t0, last_edited_by: null }];

  // Alice and Bob both load f1 at t0. Alice saves first.
  const a = await guardedFindingUpdate(db, { auditId: "a1", findingId: "f1", expected: t0, patch: { client_status: "excluded", last_edited_by: "u-alice" } });
  check("fresh token writes", "ok" in a && a.ok === true, a);
  const f1 = db.tables.findings[0];
  check("write applied", f1.client_status === "excluded" && f1.last_edited_by === "u-alice", f1);
  check("updated_at bumped", isStale(f1.updated_at, t0), f1.updated_at);
  check("new token returned", "ok" in a && a.ok && tsKey(a.updated_at) === tsKey(f1.updated_at), a);

  // Bob saves with the old token: rejected, nothing written.
  const b = await guardedFindingUpdate(db, { auditId: "a1", findingId: "f1", expected: t0, patch: { client_status: "included", last_edited_by: "u-bob" } });
  check("stale token rejected", "conflict" in b, b);
  check("stale rejection names Alice", "conflict" in b && b.changedBy === "Alice Analyst" && /^Changed by Alice Analyst at /.test(b.message), b);
  check("stale rejection wrote nothing", f1.client_status === "excluded" && f1.last_edited_by === "u-alice", f1);

  // Bob reloads (new token) and saves: accepted.
  const tok = f1.updated_at;
  const b2 = await guardedFindingUpdate(db, { auditId: "a1", findingId: "f1", expected: tok, patch: { client_status: "included", last_edited_by: "u-bob" } });
  check("after reload the save goes through", "ok" in b2 && b2.ok === true && f1.client_status === "included" && f1.last_edited_by === "u-bob", b2);

  // Race: Alice's write lands between Bob's read and Bob's write.
  const tok2 = f1.updated_at;
  db.beforeUpdate = () => { f1.client_status = "question_sent"; f1.last_edited_by = "u-alice"; f1.updated_at = db.tick(); };
  const race = await guardedFindingUpdate(db, { auditId: "a1", findingId: "f1", expected: tok2, patch: { client_status: "excluded", last_edited_by: "u-bob" } });
  check("race: conditional write rejected", "conflict" in race && race.changedBy === "Alice Analyst", race);
  check("race: Alice's change kept", f1.client_status === "question_sent" && f1.last_edited_by === "u-alice", f1);

  // Wrong engagement: not found.
  const wrong = await guardedFindingUpdate(db, { auditId: "other", findingId: "f1", expected: f1.updated_at, patch: { client_status: "excluded" } });
  check("other engagement's finding is not found", "ok" in wrong && wrong.ok === false, wrong);

  // Before the migration: no last_edited_by column. Still guarded by updated_at.
  const db2 = new FakeDb();
  db2.missingCols.add("findings.last_edited_by");
  const s0 = db2.tick();
  db2.tables.users = [];
  db2.tables.findings = [{ id: "g1", audit_id: "a1", client_status: "included", updated_at: s0 }];
  const m1 = await guardedFindingUpdate(db2, { auditId: "a1", findingId: "g1", expected: s0, patch: { client_status: "excluded", last_edited_by: "u-alice" } });
  check("pre-migration: write retried without last_edited_by", "ok" in m1 && m1.ok === true && db2.tables.findings[0].client_status === "excluded" && !("last_edited_by" in db2.tables.findings[0]), { m1, row: db2.tables.findings[0] });
  const m2 = await guardedFindingUpdate(db2, { auditId: "a1", findingId: "g1", expected: s0, patch: { client_status: "included" } });
  check("pre-migration: stale token still rejected", "conflict" in m2 && /^Changed by another analyst at /.test(m2.message), m2);

  // The update route wires the token through and answers 409.
  const route = fs.readFileSync(path.join(ROOT, "src/app/api/findings2/update/route.ts"), "utf8");
  check("route: reads expectedUpdatedAt", /b\.expectedUpdatedAt/.test(route));
  check("route: 409 with conflict flag", /conflict: true[\s\S]{0,120}status: 409/.test(route));
  check("route: stamps last_edited_by", /last_edited_by: userId/.test(route));
  check("route: refuses locked engagements", /ctx\.locked[\s\S]{0,200}status: 409/.test(route));
  const drawer = fs.readFileSync(path.join(ROOT, "src/components/findings2/FindingDrawer.tsx"), "utf8");
  check("drawer: sends its updated_at", /expectedUpdatedAt: f\.updated_at/.test(drawer));
  check("drawer: offers Reload on conflict", /r\.conflict[\s\S]*onReload\(\)/.test(drawer));
  check("drawer: shows last edited by", /Last edited by/.test(drawer));
  check("drawer: no assignment controls (no assignment step in the process)", !/Assign to me|assign_me/.test(drawer));
}

async function ownerOnlySettings() {
  const admin = new FakeDb();
  admin.tables.users = [
    { id: "owner", is_platform_owner: true, app_role: "member", full_name: "Owner" },
    { id: "super", is_platform_owner: false, app_role: "super_user", full_name: "Super" },
    { id: "analyst", is_platform_owner: false, app_role: "analyst", full_name: "Analyst" },
    { id: "member", is_platform_owner: false, app_role: "member", full_name: "Member" },
  ];
  // getActor uses .single(): route it to maybeSingle on this fake.
  admin.from = (t: string) => { const q: any = new Q(admin, t); q.single = () => q.maybeSingle(); return q; };
  for (const [id, ok] of [["owner", true], ["super", true], ["analyst", false], ["member", false], ["nobody", false]] as const) {
    const g = await clientSettingsGate(admin, id);
    check(`settings gate: ${id} ${ok ? "may" : "may not"} save`, g.ok === ok, g);
    const gg = g as any;
    if (!gg.ok) check(`settings gate: ${id} gets 403 with the read-only note`, gg.status === 403 && gg.error === SETTINGS_READ_ONLY_NOTE, g);
  }
  check("canEditClientSettings(null) is false", canEditClientSettings(null) === false);

  const route = fs.readFileSync(path.join(ROOT, "src/app/api/client-settings/route.ts"), "utf8");
  const gateAt = route.indexOf("clientSettingsGate(admin, user.id)");
  const writeAt = route.indexOf('.from("organizations").update(');
  check("client-settings route checks the gate before writing", gateAt > 0 && writeAt > gateAt, { gateAt, writeAt });
  const view = fs.readFileSync(path.join(ROOT, "src/components/engagement/ClientSettingsView.tsx"), "utf8");
  check("client settings page is read-only for analysts", /const ro = !p\.canEdit/.test(view) && (view.match(/disabled=\{ro\}/g) || []).length >= 3 && /SETTINGS_READ_ONLY_NOTE/.test(view));
  const page = fs.readFileSync(path.join(ROOT, "src/app/client-settings/page.tsx"), "utf8");
  check("client settings page passes canEdit from the role", /canEditClientSettings\(await getActor\(/.test(page));
}

function presence() {
  const now = Date.parse("2026-12-01T12:00:00Z");
  const rows = [
    { user_id: "me", seen_at: "2026-12-01T11:59:50Z" },
    { user_id: "a", seen_at: "2026-12-01T11:59:00Z", name: "Ann" },
    { user_id: "b", seen_at: "2026-12-01T11:57:59Z", name: "Ben" },   // 2m01s ago: gone
    { user_id: "c", seen_at: "2026-12-01T11:59:30Z", name: "Cy" },
    { user_id: "a", seen_at: "2026-12-01T11:58:30Z", name: "Ann" },  // older duplicate
  ];
  const o = othersPresent(rows, "me", now);
  check("presence: not me, within 2 minutes, one per person, newest first", JSON.stringify(o.map((r) => r.user_id)) === JSON.stringify(["c", "a"]), o);
  check("presence text", presenceText(["Cy", "Ann"]) === "Also open: Cy, Ann" && presenceText([]) === "" && presenceText(["A", "B", "C", "D", "E"]) === "Also open: A, B, C and 2 more");
  const bars = fs.readFileSync(path.join(ROOT, "src/components/layout/ClientShellBars.tsx"), "utf8");
  check("presence shown on Findings, Summary and Workbooks", /PRESENCE_PAGES = \["\/findings", "\/summary", "\/workbooks"\]/.test(bars) && /<PresenceHint/.test(bars));
  const mig = fs.readFileSync(path.join(ROOT, "supabase-multi-analyst-migration.sql"), "utf8");
  check("migration: presence table, edit columns, trigger, RLS", ["create table if not exists engagement_presence", "add column if not exists last_edited_by", "add column if not exists updated_at", "create trigger trg_findings_touch_updated_at", "enable row level security", "org_members"].every((s) => mig.includes(s)));
  check("migration: no auth.user_org_id()", !/auth\.user_org_id/.test(mig));
}

function diffShaping() {
  const prev: DiffRow[] = [
    { rule_id: "R1", charge_code: "100", title: "Price below Medicare", owner_dept: "Chargemaster / Finance", client_status: "included", net_realizable: 1000, financial_impact: 2000 },
    { rule_id: "R2", charge_code: "200", title: "Missing modifier", owner_dept: "Surgery / OR / Endoscopy", client_status: "included", net_realizable: 500, financial_impact: 500 },
    { rule_id: "R3", charge_code: "300", title: "Retired code", owner_dept: "PFS / HIM", client_status: "excluded", net_realizable: 0 },
  ];
  const next: DiffRow[] = [
    { rule_id: "R1", charge_code: "100", title: "Price below Medicare", owner_dept: "Chargemaster / Finance", client_status: "question_sent", net_realizable: 1500, financial_impact: 2000 },
    { rule_id: "R3", charge_code: "300", title: "Retired code", owner_dept: "PFS / HIM", client_status: "excluded", net_realizable: 0 },
    { rule_id: "R4", charge_code: "400", title: "Drug units", owner_dept: "Pharmacy", client_status: "included", net_realizable: 250 },
    { rule_id: "R5", basis: "Denial pattern", title: "Denials on 0636", owner_dept: "PFS / HIM", client_status: "included", net_realizable: null },
  ];
  const d = diffRuns(prev, next, "2026-12-01T12:00:00.000Z");
  const h = diffHeadline(d)!;
  check("headline counts", h.newCount === 2 && h.resolvedCount === 1 && h.changedCount === 1 && h.unchangedCount === 1, h);
  check("headline net: +250 new, -500 resolved, +500 changed = +250", h.netNew === 250 && h.netResolved === 500 && h.netChanged === 500 && h.netChange === 250, h);
  check("headline: not a first run", h.firstRun === false);
  check("headline null without a diff", diffHeadline(null) === null);
  check("first run flagged", diffHeadline(diffRuns([], next))!.firstRun === true);
  check("signed money", signedMoney(250) === "+$250" && signedMoney(-1234.4) === "-$1,234" && signedMoney(0) === "$0");

  const ch = diffViewRows("aud-1", "changed", diffPage(d, "changed").items);
  check("changed row: finding, owner, net and status before/after", ch.length === 1 && ch[0].finding === "Price below Medicare" && ch[0].owner === "Chargemaster / Finance"
    && ch[0].netBefore === 1000 && ch[0].netAfter === 1500 && ch[0].statusBefore === "Included" && ch[0].statusAfter === "Question sent", ch);
  check("changed row: what changed", ch[0].what === "Changed: status, net", ch[0].what);
  check("changed row: links to the finding by rule and charge code", ch[0].href === "/findings?auditId=aud-1&rule=R1&q=100", ch[0].href);
  const nw = diffViewRows("aud-1", "new", diffPage(d, "new").items);
  check("new rows: no before side", nw.length === 2 && nw.every((r) => r.netBefore === null && r.statusBefore === null && r.statusAfter === "Included"), nw);
  const notTied = nw.find((r) => r.rule === "R5")!;
  check("new row not tied to a line: no charge code, link by rule only", notTied && notTied.code === null && notTied.href === "/findings?auditId=aud-1&rule=R5", notTied);
  const rs = diffViewRows("aud-1", "resolved", diffPage(d, "resolved").items);
  check("resolved row: before only, searched by code", rs.length === 1 && rs[0].netBefore === 500 && rs[0].netAfter === null && rs[0].statusAfter === null && rs[0].href === "/findings?auditId=aud-1&q=200", rs);
  check("findingHref encodes", findingHref("a b", { rule_id: "#20", charge_code: "A&B" }, "new") === "/findings?auditId=a+b&rule=%2320&q=A%26B");

  const view = fs.readFileSync(path.join(ROOT, "src/components/engagement/RunDiffView.tsx"), "utf8");
  check("changes view reads the diff API per list", /\/api\/scan-jobs\/\$\{auditId\}\/diff\?kind=\$\{kind\}/.test(view));
  check("changes view has the seven columns", ["Finding", "Charge code", "Owner", "Net before", "Net after", "Status before", "Status after"].every((c) => view.includes(`>${c}</th>`)));
  const summary = fs.readFileSync(path.join(ROOT, "src/app/summary/page.tsx"), "utf8");
  check("Summary ?view=changes renders the comparison", /view === "changes"[\s\S]{0,80}RunDiffView/.test(summary));
  const hist = fs.readFileSync(path.join(ROOT, "src/app/history/page.tsx"), "utf8");
  check("History shows the latest comparison", /SinceLastRunCard/.test(hist));
}

function noGregOnScreen() {
  const files: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(tsx?|jsx?)$/.test(e.name)) files.push(p);
    }
  };
  walk(path.join(ROOT, "src"));
  const hits: string[] = [];
  for (const f of files) {
    const text = fs.readFileSync(f, "utf8");
    if (!/Greg/.test(text)) continue;
    const sf = ts.createSourceFile(f, text, ts.ScriptTarget.Latest, true, f.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const visit = (n: ts.Node) => {
      let s: string | null = null;
      if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) s = n.text;
      else if (ts.isJsxText(n)) s = n.getText(sf);
      // Module specifiers ("@/lib/greg-model") are code, not copy.
      const inImport = n.parent && (ts.isImportDeclaration(n.parent) || ts.isExportDeclaration(n.parent) || ts.isExternalModuleReference(n.parent));
      if (s != null && !inImport && /\bGreg\b/.test(s)) {
        const { line } = sf.getLineAndCharacterOfPosition(n.getStart(sf));
        hits.push(`${path.relative(ROOT, f)}:${line + 1}: ${s.trim().slice(0, 90)}`);
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  check(`no "Greg" in src/ string literals or JSX text (${files.length} files scanned)`, hits.length === 0, hits);
  if (hits.length) for (const h of hits) console.log(`        ${h}`);
}

(async () => {
  console.log("Multi-analyst harness");
  await concurrency();
  await ownerOnlySettings();
  presence();
  diffShaping();
  noGregOnScreen();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
