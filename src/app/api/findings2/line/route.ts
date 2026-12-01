import { NextResponse } from "next/server";
import { isMissingColumnError } from "@/lib/greg-model";
import { auditContext, selectFindingsPart2Safe } from "@/components/findings2/server";
import { engagementPart2, scrubClaimIds } from "@/lib/part2";
import { editMetaFor } from "@/components/findings2/multi-analyst";
import { FULL_COLS, STATUS_LABEL, lineTag, normStatus, stripTags, type FullFinding } from "@/components/findings2/lib";

export const runtime = "nodejs";

interface Act { at: string | null; what: string; detail: string; who?: string | null }

// One CDM line: the charge_items row, its findings (full fields), R&U totals,
// activity (engagement_events tagged with this line plus finding fields), and
// earlier analyses of the same charge code when the client has an earlier engagement.
// Body: { auditId, chargeItemId }
export async function POST(request: Request) {
  try {
    const b = await request.json().catch(() => ({}));
    const ctx = await auditContext(b?.auditId);
    if ("error" in ctx) return NextResponse.json({ error: ctx.error }, { status: ctx.status });
    const { db, audit, orgId } = ctx;
    const id = String(b?.chargeItemId || "");
    if (!id) return NextResponse.json({ error: "chargeItemId is required" }, { status: 400 });

    const { data: item } = await db.from("charge_items").select("*").eq("id", id).eq("audit_id", audit.id).maybeSingle();
    if (!item) return NextResponse.json({ error: "Line not found in this engagement" }, { status: 404 });

    // 42 CFR Part 2: flagged findings come back without claim references.
    const { data: fData, error: fErr } = await selectFindingsPart2Safe(db, FULL_COLS, (qb) => qb.eq("audit_id", audit.id).eq("charge_item_id", id));
    if (fErr) {
      if (isMissingColumnError(fErr)) return NextResponse.json({ migrationMissing: true });
      return NextResponse.json({ error: fErr.message }, { status: 500 });
    }
    const em = await editMetaFor(db, ((fData || []) as any[]).map((f) => f.id));
    const findings = ((fData || []) as FullFinding[]).map((f) => ({ ...f, ...(em.get(f.id) || {}) }));

    const code = String((item as any).procedure_number || "").trim();
    let ruUnits: number | null = null, ruGross: number | null = null;
    if (code) {
      const { data } = await db.from("charge_usage").select("units, gross").eq("audit_id", audit.id).eq("charge_code", code);
      if (data && data.length) {
        ruUnits = (data as any[]).reduce((s, u) => s + (Number(u.units) || 0), 0);
        ruGross = (data as any[]).reduce((s, u) => s + (Number(u.gross) || 0), 0);
      }
    }

    // 42 CFR Part 2 on this engagement: no claim references in the activity or earlier analyses.
    const p2 = engagementPart2(audit).applies;
    // Activity: logged events for this line, then what the finding fields say.
    const activity: Act[] = [];
    const notes: Act[] = [];
    {
      const { data } = await db.from("engagement_events").select("action, detail, created_at, actor")
        .eq("audit_id", audit.id).ilike("detail", `%${lineTag(id)}%`).order("created_at", { ascending: false }).limit(200);
      const actorIds = [...new Set(((data || []) as any[]).map((e) => e.actor).filter(Boolean))];
      const names = new Map<string, string>();
      if (actorIds.length) {
        const { data: us } = await db.from("users").select("id, full_name, email").in("id", actorIds);
        for (const u of (us || []) as any[]) names.set(u.id, u.full_name || u.email);
      }
      for (const e of (data || []) as any[]) {
        const row: Act = { at: e.created_at, what: e.action === "note" ? "Note" : e.action, detail: p2 ? scrubClaimIds(stripTags(e.detail)) : stripTags(e.detail), who: names.get(e.actor) || null };
        activity.push(row);
        if (e.action === "note") notes.push(row);
      }
    }
    for (const f of findings) {
      const st = normStatus(f.client_status);
      const name = f.client_issue || f.title || "Finding";
      if (st === "answered" && f.answer) activity.push({ at: f.updated_at, what: "Answered in workbook", detail: `${name}: ${f.answer}` });
      if (st === "done") activity.push({ at: f.updated_at, what: "Marked Done by the hospital", detail: f.hospital_note ? `${name}: ${f.hospital_note}` : name });
      if (st === "wont_change") activity.push({ at: f.updated_at, what: "Hospital won't change", detail: f.hospital_note ? `${name}: ${f.hospital_note}` : name });
      if (st === "excluded" && f.exclude_reason && /prior engagement/i.test(`${f.exclude_reason} ${f.exclude_note || ""}`))
        activity.push({ at: f.created_at, what: "Exclusion carried forward", detail: `${f.exclude_reason}${f.exclude_note ? `. ${f.exclude_note}` : ""}` });
      activity.push({ at: f.created_at, what: `Flagged: ${f.title || name}`, detail: `${STATUS_LABEL[st]} · ${f.owner_dept || "No owner"}` });
    }
    activity.sort((a, c) => String(c.at || "").localeCompare(String(a.at || "")));

    // Earlier analyses of this client (same charge code on earlier engagements).
    let earlier: { hasEarlier: boolean; rows: { at: string | null; engagement: string; what: string; status: string }[] } = { hasEarlier: false, rows: [] };
    {
      const { data: prev } = await db.from("audits").select("id, name, created_at").eq("org_id", orgId).neq("id", audit.id).lt("created_at", audit.created_at).order("created_at", { ascending: false }).limit(20);
      const prevList = (prev || []) as any[];
      if (prevList.length) {
        earlier.hasEarlier = true;
        if (code) {
          const nameOf = new Map(prevList.map((a) => [a.id, a.name || "Earlier engagement"]));
          const { data: lines } = await db.from("charge_items").select("id, audit_id").in("audit_id", prevList.map((a) => a.id)).eq("procedure_number", code).limit(50);
          const lineIds = ((lines || []) as any[]).map((l) => l.id);
          if (lineIds.length) {
            let { data: pf, error } = await db.from("findings").select("audit_id, title, client_status, created_at").in("charge_item_id", lineIds).limit(100);
            if (error) ({ data: pf } = await db.from("findings").select("audit_id, title, created_at").in("charge_item_id", lineIds).limit(100));
            earlier.rows = ((pf || []) as any[]).map((p) => ({
              at: p.created_at, engagement: String(nameOf.get(p.audit_id) || "Earlier engagement"),
              what: `Flagged: ${p2 ? scrubClaimIds(p.title || "Finding") : p.title || "Finding"}`, status: p.client_status ? STATUS_LABEL[normStatus(p.client_status)] : "",
            })).sort((a, c) => String(c.at || "").localeCompare(String(a.at || "")));
          }
        }
      }
    }

    return NextResponse.json({ item, findings, ruUnits, ruGross, activity, notes, earlier });
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || "Something went wrong" }, { status: 500 });
  }
}
