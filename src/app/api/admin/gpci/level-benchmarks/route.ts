import { NextResponse } from "next/server";
import Papa from "papaparse";
import { createAdminClient } from "@/lib/supabase/admin";
import { fail, ownerRequest, sessionUser } from "@/lib/route-helpers";

export const runtime = "nodejs";
export const maxDuration = 300;

// Peer benchmark shares for the level-distribution rules (level_benchmarks).
// The table ships empty; nothing is invented. A platform admin uploads a CSV
// built from a real, named source (for example CMS outpatient utilization by
// provider and APC for the peer group), with columns:
//   service_line, level_code, share, source, year
// service_line: ED, ED_TYPE_B, CLINIC_NEW, CLINIC_EST, SURGERY_TIER,
//   ENDOSCOPY_TIER, ENDO_UPPER_GI, ENDO_COLONOSCOPY, ENDO_SIGMOIDOSCOPY,
//   ENDO_BRONCHOSCOPY, ENDO_CYSTOSCOPY
// level_code: the billed level code (99281..99285, 99291, G0380..G0384,
//   99202..99205, 99211..99215), L1..L9 for CDM tiers, DIAG / THER for endoscopy.
// share: a fraction (0.25) or a percentage (25); each service line is normalized.
// Uploading replaces the rows for the same service line, year and source.
//
// GET  any signed-in user: what is loaded
// POST platform admin: multipart "file" or JSON { csv }

const LINES = new Set(["ED", "ED_TYPE_B", "CLINIC_NEW", "CLINIC_EST", "SURGERY_TIER", "ENDOSCOPY_TIER", "ENDO_UPPER_GI", "ENDO_COLONOSCOPY", "ENDO_SIGMOIDOSCOPY", "ENDO_BRONCHOSCOPY", "ENDO_CYSTOSCOPY"]);
const MISSING = "The level benchmark table is not set up yet. Run supabase-locality-levels-migration.sql first.";
const isMissing = (e: any) => !!e && (e.code === "42P01" || e.code === "PGRST205" || /relation .* does not exist|could not find the table/i.test(e.message || ""));

export async function GET() {
  const user = await sessionUser();
  if (!user) return fail("Not authenticated", 401);
  const db = createAdminClient();
  const { data, error } = await db.from("level_benchmarks").select("service_line, level_code, share, source, year").order("service_line").limit(5000);
  if (error) return isMissing(error) ? NextResponse.json({ loaded: 0, missing: true, message: MISSING, lines: [] }) : fail(error.message, 500);
  const by = new Map<string, { service_line: string; year: number | null; source: string | null; levels: number }>();
  for (const r of data || []) {
    const k = `${r.service_line}|${r.year}|${r.source}`;
    const g = by.get(k) || { service_line: r.service_line, year: r.year, source: r.source, levels: 0 };
    g.levels++; by.set(k, g);
  }
  return NextResponse.json({ loaded: (data || []).length, lines: [...by.values()] });
}

export async function POST(request: Request) {
  const auth = await ownerRequest();
  if (!auth.ok) return auth.res;
  let text = "";
  try {
    if ((request.headers.get("content-type") || "").includes("multipart/form-data")) {
      const f = (await request.formData()).get("file");
      if (!f || typeof f === "string") return fail("Attach the benchmark CSV as \"file\".");
      text = await (f as File).text();
    } else text = String(((await request.json().catch(() => ({}))) as any).csv || "");
  } catch (e: any) { return fail(`Could not read the upload: ${e?.message || "unknown error"}`); }
  const rows = (Papa.parse(text.replace(/^﻿/, ""), { header: true, skipEmptyLines: true }).data as any[])
    .map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k.trim().toLowerCase().replace(/\s+/g, "_"), String(v ?? "").trim()])));
  const errors: string[] = [];
  const out: any[] = [];
  rows.forEach((r, i) => {
    const line = String(r.service_line || "").toUpperCase(), lvl = String(r.level_code || "").toUpperCase(), share = parseFloat(String(r.share || "").replace(/%$/, ""));
    const source = String(r.source || ""), year = parseInt(String(r.year || ""), 10);
    if (!LINES.has(line)) { errors.push(`Row ${i + 2}: unknown service_line "${r.service_line}".`); return; }
    if (!lvl) { errors.push(`Row ${i + 2}: level_code is blank.`); return; }
    if (!Number.isFinite(share) || share < 0) { errors.push(`Row ${i + 2}: share is not a number.`); return; }
    if (!source) { errors.push(`Row ${i + 2}: source is blank. Name the published source of the shares.`); return; }
    if (!Number.isFinite(year)) { errors.push(`Row ${i + 2}: year is blank.`); return; }
    out.push({ service_line: line, level_code: lvl, share, source, year, uploaded_by: auth.userId });
  });
  if (errors.length) return fail(errors.slice(0, 20).join(" "));
  if (!out.length) return fail("No benchmark rows found. Columns: service_line, level_code, share, source, year.");
  const db = auth.admin;
  const groups = new Map<string, any>();
  for (const r of out) groups.set(`${r.service_line}|${r.year}|${r.source}`, r);
  for (const g of groups.values()) {
    const { error } = await db.from("level_benchmarks").delete().eq("service_line", g.service_line).eq("year", g.year).eq("source", g.source);
    if (error) return isMissing(error) ? fail(MISSING, 409) : fail(error.message, 500);
  }
  const { error } = await db.from("level_benchmarks").insert(out);
  if (error) return fail(error.message, 500);
  return NextResponse.json({ ok: true, loaded: out.length, groups: groups.size });
}
