import { NextResponse } from "next/server";
import { fail, ownerRequest } from "@/lib/route-helpers";
import { loadCliaWaived, STEP_BUDGET_MS } from "@/lib/reference-wave4-load";
import { appReadSheets } from "@/lib/reference-wave4";
import { runReferenceStep, refreshStatusCode } from "@/lib/reference-dispatch";

export const runtime = "nodejs";
// 300 s (Vercel fluid compute limit): reading one CMS change-request PDF can take close to a minute.
export const maxDuration = 300;
const BUDGET_MS = Math.max(STEP_BUDGET_MS, (maxDuration - 60) * 1000);

// The CLIA waived-test list (which codes take modifier QW) in clia_waived_tests.
// Platform admin only. CMS retired its single waived-test list, so the list is
// built from the CMS "New Waived Tests" change requests.
//
// POST JSON {} or { full?, restart? }  crawl the CMS transmittal pages (first
//      build: every year since 2010; later: this year and last year) and union
//      the codes. Resumable: 202 { status: "partial", next: true, progress }
//      means call again (same as /api/admin/reference-refresh { key: "clia_waived" }).
// POST JSON { url }  add the codes of one CMS change request PDF to the list.
// POST multipart "file"  a list downloaded by hand (xlsx, csv or pdf with a CPT /
//      HCPCS code column) replaces the list. The FDA CLIA download has no CPT codes.
export async function POST(request: Request) {
  const t0 = Date.now();
  const auth = await ownerRequest();
  if (!auth.ok) return auth.res;
  const ct = request.headers.get("content-type") || "";
  try {
    let buf: Uint8Array | null = null, fileName: string | null = null, url: string | null = null;
    if (ct.includes("multipart/form-data")) {
      const f = (await request.formData()).get("file");
      if (!f || typeof f === "string") return fail('Attach the CMS waived-test list as "file".');
      fileName = (f as File).name || null;
      buf = new Uint8Array(await (f as File).arrayBuffer());
    } else {
      const body = await request.json().catch(() => ({}));
      if (body?.url && !/^https:\/\/www\.cms\.gov\/[^?#]+\.(pdf|xlsx|csv|zip)$/i.test(String(body.url))) return fail("The url must be a CMS file link (https://www.cms.gov/...pdf, .xlsx, .csv or .zip).");
      url = body?.url ? String(body.url) : null;
      if (!url) {
        const r = await runReferenceStep(auth.admin, "clia_waived", { deadline: t0 + BUDGET_MS, full: !!body?.full, restart: !!body?.restart });
        return NextResponse.json({ ok: r.status === "loaded", ...r }, { status: refreshStatusCode(r) });
      }
    }
    const r = await loadCliaWaived(auth.admin, { buf, fileName, url, readSheets: appReadSheets });
    return NextResponse.json({ ok: r.status === "loaded", ...r }, { status: r.status === "loaded" ? 200 : 422 });
  } catch (e: any) {
    return fail(`The waived-test list could not be loaded: ${e?.message || "unknown error"}`, 500);
  }
}
