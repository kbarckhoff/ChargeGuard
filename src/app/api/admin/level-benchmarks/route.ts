import { NextResponse } from "next/server";
import Papa from "papaparse";
import { fail, ownerRequest } from "@/lib/route-helpers";
import { loadLevelBenchmarks, dataYearFromFileName, STEP_BUDGET_MS } from "@/lib/reference-wave4-load";
import { runReferenceStep, refreshStatusCode } from "@/lib/reference-dispatch";

export const runtime = "nodejs";
export const maxDuration = 300;

// Load the national level distribution benchmarks (X1 to X4) from data.cms.gov
// into level_benchmarks (+ the HCPCS to APC map in apc_hcpcs_map). Platform admin only.
//
// POST JSON {} or { only?: ["em" | "apc"], restart?: true }
//      the server resolves the newest release of "Medicare Physician & Other
//      Practitioners - by Geography and Service" and "Medicare Outpatient
//      Hospitals - by Geography and Service" from the data.cms.gov catalog and
//      pulls the national rows through the data API. Resumable: an answer of
//      202 { status: "partial", next: true, progress } means call again (same
//      as POST /api/admin/reference-refresh { key: "level_benchmarks" }).
// POST multipart "physician" and / or "outpatient" = CSV exports of those
//      datasets (national rows are enough; the full files are larger than the
//      ~4.5 MB request limit on Vercel), optional "year" (else read from the
//      file name, e.g. MUP_PHY_R26_P05_V10_D24_Geo.csv -> 2024).
// (The CSV upload at /api/admin/gpci/level-benchmarks stays for peer-group shares
// from any other named source.)
export async function POST(request: Request) {
  const t0 = Date.now();
  const auth = await ownerRequest();
  if (!auth.ok) return auth.res;
  const ct = request.headers.get("content-type") || "";
  try {
    if (ct.includes("multipart/form-data")) {
      const form = await request.formData();
      const rowsOf = async (k: string) => {
        const f = form.get(k);
        if (!f || typeof f === "string") return { rows: null as any[] | null, name: null as string | null };
        const text = (await (f as File).text()).replace(/^﻿/, "");
        return { rows: Papa.parse(text, { header: true, skipEmptyLines: true }).data as any[], name: (f as File).name || null };
      };
      const ph = await rowsOf("physician"), op = await rowsOf("outpatient");
      if (!ph.rows && !op.rows) return fail('Attach the data.cms.gov CSV as "physician" and / or "outpatient".');
      const y = parseInt(String(form.get("year") || ""), 10);
      const only = [...(ph.rows ? ["em"] : []), ...(op.rows ? ["apc"] : [])] as ("em" | "apc")[];
      const r = await loadLevelBenchmarks(auth.admin, {
        physicianRows: ph.rows, outpatientRows: op.rows, only,
        physicianYear: Number.isFinite(y) ? y : dataYearFromFileName(ph.name),
        outpatientYear: Number.isFinite(y) ? y : dataYearFromFileName(op.name),
      });
      return NextResponse.json({ ok: r.status === "loaded" && !(r.problems || []).length, ...r }, { status: r.status === "loaded" ? 200 : 422 });
    }
    const body = await request.json().catch(() => ({}));
    const only = Array.isArray(body?.only) ? body.only.filter((k: any) => k === "em" || k === "apc") : undefined;
    const r = await runReferenceStep(auth.admin, "level_benchmarks", { deadline: t0 + STEP_BUDGET_MS, only: only?.length ? only : undefined, restart: !!body?.restart });
    return NextResponse.json({ ok: r.status === "loaded" && !(r.problems || []).length, ...r }, { status: refreshStatusCode(r) });
  } catch (e: any) {
    return fail(`The level benchmarks could not be loaded: ${e?.message || "unknown error"}`, 500);
  }
}
