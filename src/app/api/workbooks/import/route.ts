import { NextResponse } from "next/server";
import { DEPARTMENTS } from "@/lib/greg-model";
import { QUESTION_BY_ID, isAnswered } from "@/lib/setup-questions";
import { logEvent } from "@/lib/engagement-data";
import { lineStatusFrom, parseReturnedWorkbook, resolveWorkbookRows } from "@/lib/workbook-builder";
import { engagementRequest, fail } from "@/lib/route-helpers";

export const runtime = "nodejs";

// POST /api/workbooks/import  (multipart: file, auditId, department, apply?)
// Reads a returned department workbook (the same xlsx we built) by its hidden
// Row ID columns. A row whose id no longer exists (the analysis was re-run after
// the workbook was built, so the findings got new ids) is matched by its hidden
// Row Key (rule + charge code) against this engagement + department's current
// findings. Without apply=1 it returns a preview; with apply=1 it writes:
//   questions with an answer      -> client_status 'answered' + answer
//   lines marked Done             -> client_status 'done'
//   lines marked Won't change     -> client_status 'wont_change' + hospital_note
//   Open Items answers            -> merged into audits.metadata.setup_facts
// then sets the workbook to 'imported' and writes history events.
export async function POST(request: Request) {
  const form = await request.formData().catch(() => null);
  if (!form) return fail("Upload the returned workbook file.");
  const auditId = String(form.get("auditId") || "");
  const dept = String(form.get("department") || "");
  const apply = String(form.get("apply") || "") === "1";
  const file = form.get("file");
  const r = await engagementRequest(auditId, { write: apply });
  if (!r.ok) return r.res;
  const { admin, ctx } = r;
  if (!(DEPARTMENTS as readonly string[]).includes(dept)) return fail("Unknown department");
  if (!file || typeof file === "string") return fail("Upload the returned workbook file.");

  let parsed;
  try { parsed = parseReturnedWorkbook(Buffer.from(await (file as File).arrayBuffer())); }
  catch { return fail("That file couldn't be read as an Excel workbook."); }

  if (parsed.marker && parsed.marker.includes("|")) {
    const [aid, d] = parsed.marker.split("|");
    if (aid !== ctx.audit.id) return fail("This workbook was built for a different engagement.");
    if (d !== dept) return fail(`This is the ${d} workbook, not ${dept}.`);
  }
  if (!parsed.questions.length && !parsed.lines.length && !parsed.openItems.length) {
    return fail("No questions, lines or open items were found. Use the workbook Converge built for this department (the hidden Row ID column must stay in place).");
  }

  // Only findings of this engagement and department, and never internal ones.
  // Load the department's current findings, then match each returned row by
  // Row ID first and by its stable Row Key second (see resolveWorkbookRows).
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
  const resolved = resolveWorkbookRows([...parsed.questions, ...parsed.lines], current, dept);
  // Rewrite each returned row to the current finding id; drop unmatched rows.
  const seen = new Set<string>();
  const remap = <T extends { id: string }>(xs: T[]): T[] => xs.flatMap((x) => {
    const f = resolved.byRowId.get(x.id);
    if (!f || seen.has(f.id)) return [];
    seen.add(f.id);
    return [{ ...x, id: f.id }];
  });
  const qRows = remap(parsed.questions);
  const lRows = remap(parsed.lines);
  const known = new Map<string, any>([...resolved.byRowId.values()].map((f) => [f.id, f]));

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
  const facts = (ctx.audit.metadata?.setup_facts || {}) as Record<string, string>;
  const factAnswers = parsed.openItems.filter((o) => QUESTION_BY_ID[o.qid] && isAnswered(o.answer) && facts[o.qid] !== o.answer);
  const unknown = resolved.unknown.length;

  const preview = {
    file: (file as File).name,
    questions: { total: qRows.length, answered: answers.length, blank: blankQs.length },
    lines: { total: lRows.length, done: done.length, wontChange: wont.length },
    matchedByKey: resolved.byKey,
    items: [
      ...answers.slice(0, 50).map((q) => ({ item: q.question, answer: q.answer, effect: "Finding moves to Answered for your review." })),
      ...blankQs.slice(0, 20).map((q) => ({ item: q.question, answer: "", effect: "Stays open; carried to the next version." })),
      ...factAnswers.map((o) => ({ item: QUESTION_BY_ID[o.qid].question, answer: o.answer, effect: `Setup question ${QUESTION_BY_ID[o.qid].n} answered. Blocked rules can run on the next re-run.` })),
      ...(wont.length ? [{ item: `${wont.length} line${wont.length === 1 ? "" : "s"}`, answer: `Won't change${wont[0].note ? `: "${wont[0].note}"` : ""}${wont.length > 1 ? " and others" : ""}`, effect: "Shows as Won't change on the line. It stays in the deliverables unless you exclude it." }] : []),
      ...(done.length ? [{ item: `${done.length} line${done.length === 1 ? "" : "s"}`, answer: "Done", effect: "Marked Done." }] : []),
    ],
    openItems: factAnswers.length,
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
  if (factAnswers.length) {
    const { data: a } = await admin.from("audits").select("metadata").eq("id", ctx.audit.id).single();
    const meta = (a?.metadata || {}) as Record<string, any>;
    const next = { ...(meta.setup_facts || {}) };
    for (const o of factAnswers) next[o.qid] = o.answer.slice(0, 2000);
    await admin.from("audits").update({ metadata: { ...meta, setup_facts: next } }).eq("id", ctx.audit.id);
  }
  const now = new Date().toISOString();
  const { data: wbRow } = await admin.from("workbooks").select("id").eq("audit_id", ctx.audit.id).eq("department", dept).maybeSingle();
  const patch = { status: "imported", returned_at: now, imported_at: now, updated_at: now };
  if (wbRow) await admin.from("workbooks").update(patch).eq("id", wbRow.id);
  else await admin.from("workbooks").insert({ audit_id: ctx.audit.id, org_id: ctx.orgId, department: dept, ...patch });

  const detail = [
    `${answers.length} answer${answers.length === 1 ? "" : "s"}`,
    `${done.length} line${done.length === 1 ? "" : "s"} Done`,
    `${wont.length} Won't change`,
    factAnswers.length ? `${factAnswers.length} setup answer${factAnswers.length === 1 ? "" : "s"}` : "",
  ].filter(Boolean).join(", ");
  await logEvent(admin, { auditId: ctx.audit.id, orgId: ctx.orgId, actor: ctx.userId, action: "Imported workbook", dept, detail });
  if (factAnswers.length) {
    await logEvent(admin, { auditId: ctx.audit.id, orgId: ctx.orgId, actor: ctx.userId, action: "Updated setup answers", dept,
      detail: `From the returned workbook: ${factAnswers.map((o) => `question ${QUESTION_BY_ID[o.qid].n}`).join(", ")}` });
  }
  return NextResponse.json({ ok: true, preview, applied: true });
}
