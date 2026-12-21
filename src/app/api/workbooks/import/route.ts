import { NextResponse } from "next/server";
import { DEPARTMENTS, gregRefFor, isMissingColumnError, normCodingMethod, secondaryOwnerFor, type CodingMethod } from "@/lib/greg-model";
import { QUESTION_BY_ID, isAnswered } from "@/lib/setup-questions";
import { logEvent } from "@/lib/engagement-data";
import { ALL_DEPTS, lineStatusFrom, parseMarker, parseReturnedWorkbook, resolveWorkbookRows, type ParsedLine, type ParsedQuestion } from "@/lib/workbook-builder";
import { engagementRequest, fail } from "@/lib/route-helpers";

export const runtime = "nodejs";
export const maxDuration = 300;

// POST /api/workbooks/import  (multipart: file, auditId, department?, apply?)
// Reads a returned workbook: either one department's workbook (department must
// match its marker) or the single client workbook (one tab per department;
// department may be blank or "*"). Rows are matched by their hidden Row ID; a
// row whose id no longer exists (the analysis was re-run after the workbook
// was built) is matched by its hidden Row Key (rule + charge code) against this
// engagement + department's current findings. Without apply=1 it returns a
// preview; with apply=1 it writes:
//   questions with an answer      -> client_status 'answered' + answer
//   lines marked Done             -> client_status 'done'
//   lines marked Won't change     -> client_status 'wont_change' + hospital_note
//   Open Items answers            -> merged into audits.metadata.setup_facts
//   Coding method (line tables)   -> charge_items.coding_method (Soft-coded / Hard-coded),
//                                    and retired-code findings on that line get HIM as
//                                    secondary owner when soft-coded (supabase-greg-answers-migration.sql)
// then sets each department's workbook to 'imported' and writes history events.
export async function POST(request: Request) {
  const form = await request.formData().catch(() => null);
  if (!form) return fail("Upload the returned workbook file.");
  const auditId = String(form.get("auditId") || "");
  const deptIn = String(form.get("department") || "");
  const apply = String(form.get("apply") || "") === "1";
  const file = form.get("file");
  const r = await engagementRequest(auditId, { write: apply });
  if (!r.ok) return r.res;
  const { admin, ctx } = r;
  if (deptIn && deptIn !== ALL_DEPTS && !(DEPARTMENTS as readonly string[]).includes(deptIn)) return fail("Unknown department");
  if (!file || typeof file === "string") return fail("Upload the returned workbook file.");

  let parsed;
  try { parsed = await parseReturnedWorkbook(new Uint8Array(await (file as File).arrayBuffer())); }
  catch (e: any) { return fail(/xls file/i.test(e?.message || "") ? e.message : "That file couldn't be read as an Excel workbook (.xlsx)."); }

  const mk = parseMarker(parsed.marker);
  if (mk && mk.auditId !== ctx.audit.id) return fail("This workbook was built for a different engagement.");
  const combined = mk ? mk.dept === ALL_DEPTS : !deptIn || deptIn === ALL_DEPTS;
  if (!combined) {
    const want = deptIn || mk?.dept || "";
    if (mk && deptIn && mk.dept !== deptIn) return fail(mk.dept === ALL_DEPTS ? "This is the client workbook with every department. Use Import client workbook." : `This is the ${mk.dept} workbook, not ${deptIn}.`);
    if (!(DEPARTMENTS as readonly string[]).includes(want)) return fail("Pick the department this workbook belongs to.");
  } else if (deptIn && deptIn !== ALL_DEPTS) {
    return fail("This is the client workbook with every department. Use Import client workbook.");
  }
  if (!parsed.questions.length && !parsed.lines.length && !parsed.openItems.length) {
    return fail("No questions, lines or open items were found. Use the workbook Converge built (the hidden Row ID column must stay in place).");
  }

  // Department of each returned row: its sheet (client workbook) or the workbook's department.
  const single = combined ? null : (deptIn || mk!.dept);
  const deptOf = (x: ParsedQuestion | ParsedLine) => single || x.dept || "";
  const depts = [...new Set([...parsed.questions, ...parsed.lines].map(deptOf).filter(Boolean))];
  if (combined && [...parsed.questions, ...parsed.lines].some((x) => !x.dept)) return fail("A department tab was renamed, so its rows can't be matched. Keep the tab names Converge wrote.");

  // Current findings of this engagement (never internal ones; resolveWorkbookRows filters).
  const current: any[] = [];
  for (let off = 0; ; off += 1000) {
    const { data, error } = await admin.from("findings")
      .select("id, rule_id, charge_item_id, charge_code, basis, title, owner_dept, client_status, answer, hospital_note, question")
      .eq("audit_id", ctx.audit.id).order("id").range(off, off + 999);
    if (error) return fail(error.message, 500);
    if (!data?.length) break;
    current.push(...data);
    if (data.length < 1000) break;
  }

  const seen = new Set<string>();
  const qRows: ParsedQuestion[] = [], lRows: ParsedLine[] = [];
  const known = new Map<string, any>();
  let unknown = 0, matchedByKey = 0;
  for (const d of depts) {
    const qs = parsed.questions.filter((x) => deptOf(x) === d), ls = parsed.lines.filter((x) => deptOf(x) === d);
    const resolved = resolveWorkbookRows([...qs, ...ls], current, d);
    unknown += resolved.unknown.length; matchedByKey += resolved.byKey;
    for (const f of resolved.byRowId.values()) known.set(f.id, f);
    const remap = <T extends { id: string }>(xs: T[], out: T[]) => { for (const x of xs) { const f = resolved.byRowId.get(x.id); if (!f || seen.has(f.id)) continue; seen.add(f.id); out.push({ ...x, id: f.id }); } };
    remap(qs, qRows); remap(ls, lRows);
  }

  const answers = qRows.filter((q) => q.answer && q.answer !== (known.get(q.id).answer || ""));
  const blankQs = qRows.filter((q) => !q.answer);
  const done: string[] = [];
  const wont: { id: string; note: string; cdm: string }[] = [];
  for (const l of lRows) {
    const s = lineStatusFrom(l.status);
    const cur = known.get(l.id);
    if (s.status === "done" && cur.client_status !== "done") done.push(l.id);
    if (s.status === "wont_change" && (cur.client_status !== "wont_change" || (cur.hospital_note || "") !== s.note)) wont.push({ id: l.id, note: s.note, cdm: l.cdmCode });
  }
  // Coding method answers, one per CDM line (the last one read wins).
  const coding = new Map<string, CodingMethod>();
  for (const l of lRows) {
    const m = normCodingMethod(l.codingMethod);
    const cur = known.get(l.id);
    if (m && cur?.charge_item_id) coding.set(String(cur.charge_item_id), m);
  }
  const facts = (ctx.audit.metadata?.setup_facts || {}) as Record<string, string>;
  const factAnswers = parsed.openItems.filter((o) => QUESTION_BY_ID[o.qid] && isAnswered(o.answer) && facts[o.qid] !== o.answer);

  const preview = {
    file: (file as File).name,
    combined,
    departments: depts,
    questions: { total: qRows.length, answered: answers.length, blank: blankQs.length },
    lines: { total: lRows.length, done: done.length, wontChange: wont.length },
    matchedByKey,
    items: [
      ...answers.slice(0, 50).map((q) => ({ item: q.question, answer: q.answer, effect: "Finding moves to Answered for your review." })),
      ...blankQs.slice(0, 20).map((q) => ({ item: q.question, answer: "", effect: "Stays open; carried to the next version." })),
      ...factAnswers.map((o) => ({ item: QUESTION_BY_ID[o.qid].question, answer: o.answer, effect: `Setup question ${QUESTION_BY_ID[o.qid].n} answered. Blocked rules can run on the next re-run.` })),
      ...(wont.length ? [{ item: `${wont.length} line${wont.length === 1 ? "" : "s"}`, answer: `Won't change${wont[0].note ? `: "${wont[0].note}"` : ""}${wont.length > 1 ? " and others" : ""}`, effect: "Shows as Won't change on the line. It stays in the deliverables unless you exclude it." }] : []),
      ...(done.length ? [{ item: `${done.length} line${done.length === 1 ? "" : "s"}`, answer: "Done", effect: "Marked Done." }] : []),
      ...(coding.size ? [{ item: `${coding.size} CDM line${coding.size === 1 ? "" : "s"}`, answer: `Coding method: ${[...new Set(coding.values())].join(", ")}`, effect: "Saved on the CDM line. Retired codes on soft-coded lines also go to PFS / HIM." }] : []),
    ],
    openItems: factAnswers.length,
    codingMethods: coding.size,
    unknown,
  };
  if (!apply) return NextResponse.json({ ok: true, preview });

  // ── Apply ──
  for (const q of answers) {
    const { error } = await admin.from("findings").update({ client_status: "answered", answer: q.answer.slice(0, 4000) }).eq("id", q.id);
    if (error) return fail(error.message, 500);
  }
  for (let i = 0; i < done.length; i += 300) {
    const { error } = await admin.from("findings").update({ client_status: "done" }).in("id", done.slice(i, i + 300));
    if (error) return fail(error.message, 500);
  }
  for (const w of wont) {
    const { error } = await admin.from("findings").update({ client_status: "wont_change", hospital_note: w.note.slice(0, 2000) || null }).eq("id", w.id);
    if (error) return fail(error.message, 500);
  }
  let codingSaved = 0, codingNote = "";
  if (coding.size) {
    for (const [itemId, m] of coding) {
      const { error } = await admin.from("charge_items").update({ coding_method: m }).eq("id", itemId).eq("audit_id", ctx.audit.id);
      if (error) { codingNote = isMissingColumnError(error) ? " Coding method not saved: run supabase-greg-answers-migration.sql." : ` Coding method not saved (${error.message}).`; break; }
      codingSaved++;
      // Retired-code findings on this line: HIM is the secondary owner when the line is soft-coded.
      const retired = current.filter((f) => String(f.charge_item_id || "") === itemId && gregRefFor(f.rule_id, null) === "#20").map((f) => f.id);
      if (retired.length) await admin.from("findings").update({ secondary_dept: secondaryOwnerFor("12", m) }).in("id", retired);
    }
  }
  if (factAnswers.length) {
    const { data: a } = await admin.from("audits").select("metadata").eq("id", ctx.audit.id).single();
    const meta = (a?.metadata || {}) as Record<string, any>;
    const next = { ...(meta.setup_facts || {}) };
    for (const o of factAnswers) next[o.qid] = o.answer.slice(0, 2000);
    await admin.from("audits").update({ metadata: { ...meta, setup_facts: next } }).eq("id", ctx.audit.id);
  }
  const now = new Date().toISOString();
  const patch = { status: "imported", returned_at: now, imported_at: now, updated_at: now };
  for (const d of depts.length ? depts : single ? [single] : []) {
    const { data: wbRow } = await admin.from("workbooks").select("id").eq("audit_id", ctx.audit.id).eq("department", d).maybeSingle();
    if (wbRow) await admin.from("workbooks").update(patch).eq("id", wbRow.id);
    else await admin.from("workbooks").insert({ audit_id: ctx.audit.id, org_id: ctx.orgId, department: d, ...patch });
  }

  const detail = [
    combined ? "Client workbook" : "",
    `${answers.length} answer${answers.length === 1 ? "" : "s"}`,
    `${done.length} line${done.length === 1 ? "" : "s"} Done`,
    `${wont.length} Won't change`,
    factAnswers.length ? `${factAnswers.length} setup answer${factAnswers.length === 1 ? "" : "s"}` : "",
    codingSaved ? `${codingSaved} coding method${codingSaved === 1 ? "" : "s"}` : "",
  ].filter(Boolean).join(", ") + codingNote;
  await logEvent(admin, { auditId: ctx.audit.id, orgId: ctx.orgId, actor: ctx.userId, action: "Imported workbook", dept: single, detail });
  if (factAnswers.length) {
    await logEvent(admin, { auditId: ctx.audit.id, orgId: ctx.orgId, actor: ctx.userId, action: "Updated setup answers", dept: single,
      detail: `From the returned workbook: ${factAnswers.map((o) => `question ${QUESTION_BY_ID[o.qid].n}`).join(", ")}` });
  }
  return NextResponse.json({ ok: true, preview, applied: true, warning: codingNote.trim() || undefined });
}
