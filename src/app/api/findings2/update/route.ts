import { NextResponse } from "next/server";
import { isMissingColumnError } from "@/lib/greg-model";
import { auditContext, logEvents } from "@/components/findings2/server";
import {
  EXCLUDE_REASONS, answererFor, defaultQuestion, findingTag, lineTag, normStatus, type ClientStatus,
} from "@/components/findings2/lib";

export const runtime = "nodejs";

type Action = "exclude" | "include" | "ask" | "withdraw" | "keep" | "wording" | "note";
const ACTIONS: Action[] = ["exclude", "include", "ask", "withdraw", "keep", "wording", "note"];

// Which current statuses each action applies to.
const ELIGIBLE: Partial<Record<Action, ClientStatus[]>> = {
  exclude: ["included", "question_sent", "answered", "done", "wont_change", "internal_only"],
  include: ["excluded"],
  ask: ["included", "question_sent", "answered"],
  withdraw: ["question_sent"],
  keep: ["answered"],
  wording: ["included", "question_sent", "answered", "done", "wont_change", "excluded", "internal_only"],
};

const VERB: Record<Action, string> = {
  exclude: "Excluded",
  include: "Included again",
  ask: "Question added to workbook",
  withdraw: "Question withdrawn",
  keep: "Kept in workbook",
  wording: "Edited workbook wording",
  note: "note",
};

const clip = (s: unknown, n = 2000) => String(s ?? "").trim().slice(0, n);

// Findings actions, single or bulk. Body:
//   { auditId, action, findingIds?: string[], chargeItemIds?: string[],
//     reason?, note?, level?, answerer?, question?, issue?, change?, text? }
// chargeItemIds applies the action to every eligible finding on those lines.
// note: { chargeItemIds: [id], text } adds a line note (engagement_events only).
export async function POST(request: Request) {
  try {
    const b = await request.json().catch(() => ({}));
    const ctx = await auditContext(b?.auditId);
    if ("error" in ctx) return NextResponse.json({ error: ctx.error }, { status: ctx.status });
    const { db, audit, orgId, userId } = ctx;
    if (ctx.locked) return NextResponse.json({ error: "This engagement is completed (locked). Reopen it to make changes." }, { status: 409 });

    const action = b.action as Action;
    if (!ACTIONS.includes(action)) return NextResponse.json({ error: "Unknown action" }, { status: 400 });
    const findingIds: string[] = Array.isArray(b.findingIds) ? b.findingIds.map(String).slice(0, 5000) : [];
    const lineIds: string[] = Array.isArray(b.chargeItemIds) ? b.chargeItemIds.map(String).slice(0, 5000) : [];
    const ev = (action: string, detail: string) => ({ audit_id: audit.id, org_id: orgId, actor: userId, action, detail });

    // ── Line note ──
    if (action === "note") {
      const text = clip(b.text, 4000);
      const id = lineIds[0];
      if (!id || !text) return NextResponse.json({ error: "A line and a note are required" }, { status: 400 });
      const { data: line } = await db.from("charge_items").select("id, procedure_number").eq("id", id).eq("audit_id", audit.id).maybeSingle();
      if (!line) return NextResponse.json({ error: "Line not found in this engagement" }, { status: 404 });
      const { error } = await db.from("engagement_events").insert(ev("note", `Charge ${(line as any).procedure_number || ""}: ${text} ${lineTag(id)}`));
      if (error) return NextResponse.json({ error: /relation|does not exist|schema cache/i.test(error.message) ? "Notes need supabase-greg-model-migration.sql. Run it in Supabase, then try again." : error.message }, { status: 500 });
      return NextResponse.json({ ok: true });
    }

    if (!findingIds.length && !lineIds.length) return NextResponse.json({ error: "Nothing selected" }, { status: 400 });
    if (action === "wording" && findingIds.length !== 1) return NextResponse.json({ error: "Edit wording one finding at a time" }, { status: 400 });

    let reason = "";
    if (action === "exclude") {
      reason = clip(b.reason, 200);
      if (!(EXCLUDE_REASONS as readonly string[]).includes(reason)) return NextResponse.json({ error: "Choose why you're excluding it" }, { status: 400 });
    }

    // Load the targeted findings (scoped to this engagement).
    const cols = "id, charge_item_id, client_status, client_issue, title, owner_dept, level";
    const targets: any[] = [];
    const load = async (field: "id" | "charge_item_id", ids: string[]) => {
      for (let i = 0; i < ids.length; i += 200) {
        const { data, error } = await db.from("findings").select(cols).eq("audit_id", audit.id).in(field, ids.slice(i, i + 200));
        if (error) return error;
        targets.push(...(data || []));
      }
      return null;
    };
    const lErr = (findingIds.length ? await load("id", findingIds) : null) || (lineIds.length ? await load("charge_item_id", lineIds) : null);
    if (lErr) {
      if (isMissingColumnError(lErr)) return NextResponse.json({ error: "Run supabase-greg-model-migration.sql in Supabase first." }, { status: 409 });
      return NextResponse.json({ error: lErr.message }, { status: 500 });
    }
    const uniq = [...new Map(targets.map((t) => [t.id, t])).values()];
    const ok = ELIGIBLE[action] || [];
    const eligible = uniq.filter((t) => ok.includes(normStatus(t.client_status)));
    const skipped = uniq.length - eligible.length;
    if (!eligible.length) {
      return NextResponse.json({ ok: true, updated: 0, skipped, message: "None of the selected findings can take that action in their current status." });
    }

    // Build the patch (per finding for ask, since questions default per finding).
    const now = new Date().toISOString();
    const single = findingIds.length === 1 && eligible.length === 1;
    const patchFor = (t: any): Record<string, any> => {
      switch (action) {
        case "exclude": return { client_status: "excluded", exclude_reason: reason, exclude_note: clip(b.note) || null };
        case "include": return { client_status: "included", exclude_reason: null, exclude_note: null };
        case "ask": {
          const lvl = ["$", "gate", "compliance"].includes(b.level) ? b.level : (["$", "gate", "compliance"].includes(t.level) ? t.level : "$");
          return {
            client_status: "question_sent",
            question: (single && clip(b.question)) || defaultQuestion(t),
            question_level: lvl,
            suggested_answerer: clip(b.answerer, 120) || answererFor(t.owner_dept),
          };
        }
        case "withdraw": return { client_status: "included", question: null, question_level: null, suggested_answerer: null };
        case "keep": return { client_status: "included" };
        case "wording": return { client_issue: clip(b.issue) || null, client_change: clip(b.change) || null };
        default: return {};
      }
    };

    let updated = 0;
    const errors: string[] = [];
    const perFinding = action === "ask" || action === "wording";
    if (perFinding) {
      for (let i = 0; i < eligible.length; i += 20) {
        const res = await Promise.all(eligible.slice(i, i + 20).map((t) =>
          db.from("findings").update({ ...patchFor(t), updated_at: now }).eq("id", t.id).eq("audit_id", audit.id)));
        for (const r of res) { if (r.error) errors.push(r.error.message); else updated++; }
      }
    } else {
      const patch = { ...patchFor(eligible[0]), updated_at: now };
      const ids = eligible.map((t) => t.id);
      for (let i = 0; i < ids.length; i += 200) {
        const { error } = await db.from("findings").update(patch).eq("audit_id", audit.id).in("id", ids.slice(i, i + 200));
        if (error) errors.push(error.message); else updated += Math.min(200, ids.length - i);
      }
    }
    if (errors.length && !updated) {
      return NextResponse.json({ error: isMissingColumnError({ message: errors[0] }) ? "Run supabase-greg-model-migration.sql in Supabase first." : errors[0] }, { status: 500 });
    }

    // One event per line touched (findings not tied to a line get one each).
    const lineIdsTouched = [...new Set(eligible.map((t) => t.charge_item_id).filter(Boolean))] as string[];
    const codeOf = new Map<string, string>();
    for (let i = 0; i < lineIdsTouched.length; i += 200) {
      const { data } = await db.from("charge_items").select("id, procedure_number").in("id", lineIdsTouched.slice(i, i + 200));
      for (const l of (data || []) as any[]) codeOf.set(l.id, String(l.procedure_number || ""));
    }
    const extra = (() => {
      if (action === "exclude") return ` Reason: ${reason}.${clip(b.note) ? ` Note: ${clip(b.note)}` : ""}`;
      if (action === "ask") return single && clip(b.question) ? ` Question: ${clip(b.question)}` : "";
      if (action === "wording") return ` Issue: ${clip(b.issue) || "(blank)"}. What to change: ${clip(b.change) || "(blank)"}`;
      return "";
    })();
    const name = (t: any) => t.client_issue || t.title || "Finding";
    const events: ReturnType<typeof ev>[] = [];
    const byLine = new Map<string, any[]>();
    for (const t of eligible) {
      if (!t.charge_item_id) {
        events.push(ev(VERB[action], `${name(t)}.${extra} ${findingTag(t.id)}`));
        continue;
      }
      if (!byLine.has(t.charge_item_id)) byLine.set(t.charge_item_id, []);
      byLine.get(t.charge_item_id)!.push(t);
    }
    for (const [lid, fs] of byLine) {
      const what = fs.length === 1 ? name(fs[0]) : `${fs.length} findings`;
      const tags = [lineTag(lid), ...fs.slice(0, 20).map((t) => findingTag(t.id))].join(" ");
      events.push(ev(VERB[action], `Charge ${codeOf.get(lid) || ""}: ${what}.${extra} ${tags}`));
    }
    await logEvents(db, events);

    return NextResponse.json({ ok: true, updated, skipped, errors: errors.length ? errors : undefined });
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || "Something went wrong" }, { status: 500 });
  }
}
