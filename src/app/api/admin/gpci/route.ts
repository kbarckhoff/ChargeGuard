import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { fail, ownerRequest, sessionUser } from "@/lib/route-helpers";
import { formatLocalityFact, parseGpciCsv } from "@/lib/locality";

export const runtime = "nodejs";
export const maxDuration = 300;

// CMS Geographic Practice Cost Indices (cms_gpci). The table ships empty: a
// platform admin uploads the CMS GPCI file (CSV, as published with the PFS final
// rule / inside the quarterly RVU zip as GPCI<year>.csv). Until it is loaded, the
// fee-schedule pricing rules wait ("awaiting locality-adjusted fee schedule").
//
// GET    any signed-in user: localities for the setup question 1 select list
// POST   platform admin: upload a GPCI file (multipart "file", optional "year"; or JSON { csv, year })
//        replaces the rows for that year
// DELETE platform admin: ?year=YYYY removes that year's rows

const MISSING = "The GPCI table is not set up yet. Run supabase-locality-levels-migration.sql, then upload the CMS GPCI file.";
const isMissing = (e: any) => !!e && (e.code === "42P01" || e.code === "PGRST205" || /relation .* does not exist|could not find the table/i.test(e.message || ""));

export async function GET() {
  const user = await sessionUser();
  if (!user) return fail("Not authenticated", 401);
  const db = createAdminClient();
  const rows: any[] = [];
  for (let off = 0; ; off += 1000) {
    const { data, error } = await db.from("cms_gpci").select("year, mac, locality_code, locality_name, state").order("year", { ascending: false }).order("mac").order("locality_code").range(off, off + 999);
    if (error) return isMissing(error) ? NextResponse.json({ loaded: 0, missing: true, message: MISSING, localities: [] }) : fail(error.message, 500);
    rows.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  const newest = rows.length ? Math.max(...rows.map((r) => Number(r.year) || 0)) : null;
  const localities = rows.filter((r) => Number(r.year) === newest).map((r) => ({ ...r, label: formatLocalityFact(r) }));
  return NextResponse.json({ loaded: rows.length, years: [...new Set(rows.map((r) => r.year))], year: newest, localities });
}

export async function POST(request: Request) {
  const auth = await ownerRequest();
  if (!auth.ok) return auth.res;
  let text = "", yearIn: number | undefined, fileName = "upload";
  const ct = request.headers.get("content-type") || "";
  try {
    if (ct.includes("multipart/form-data")) {
      const form = await request.formData();
      const f = form.get("file");
      if (!f || typeof f === "string") return fail("Attach the CMS GPCI file (CSV) as \"file\".");
      fileName = (f as File).name || fileName;
      if (/\.xlsx?$/i.test(fileName)) return fail("Upload the GPCI file as CSV (CMS publishes GPCI<year>.csv inside the RVU zip).");
      text = await (f as File).text();
      const y = form.get("year"); if (y) yearIn = parseInt(String(y), 10);
    } else {
      const body = await request.json().catch(() => ({}));
      text = String(body.csv || "");
      if (body.year) yearIn = parseInt(String(body.year), 10);
    }
  } catch (e: any) { return fail(`Could not read the upload: ${e?.message || "unknown error"}`); }
  if (!text.trim()) return fail("The file is empty.");
  const parsed = parseGpciCsv(text, { year: Number.isFinite(yearIn as number) ? yearIn : undefined });
  if (!parsed.rows.length || !parsed.year) return fail(parsed.errors.join(" ") || "No GPCI rows found.");
  const year = parsed.year;
  const rows = parsed.rows.map((r) => ({ ...r, year, source_file: fileName, uploaded_by: auth.userId }));
  const db = auth.admin;
  const { error: delErr } = await db.from("cms_gpci").delete().eq("year", year);
  if (delErr) return isMissing(delErr) ? fail(MISSING, 409) : fail(delErr.message, 500);
  for (let i = 0; i < rows.length; i += 500) {
    const { error } = await db.from("cms_gpci").insert(rows.slice(i, i + 500));
    if (error) return fail(`Saved ${i} of ${rows.length} rows, then failed: ${error.message}. Upload the file again.`, 500);
  }
  return NextResponse.json({ ok: true, year, loaded: rows.length, skipped: parsed.skipped, warnings: parsed.errors });
}

export async function DELETE(request: Request) {
  const auth = await ownerRequest();
  if (!auth.ok) return auth.res;
  const year = parseInt(new URL(request.url).searchParams.get("year") || "", 10);
  if (!Number.isFinite(year)) return fail("Say which year to remove (?year=YYYY).");
  const { error } = await auth.admin.from("cms_gpci").delete().eq("year", year);
  if (error) return isMissing(error) ? fail(MISSING, 409) : fail(error.message, 500);
  return NextResponse.json({ ok: true, year });
}
