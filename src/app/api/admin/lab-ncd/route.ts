import { NextResponse } from "next/server";
import { fail, ownerRequest } from "@/lib/route-helpers";
import { loadLabNcd } from "@/lib/reference-wave4-load";
import { appReadSheets } from "@/lib/reference-wave4";

export const runtime = "nodejs";
export const maxDuration = 300;

// Load the CMS "Lab NCDs - ICD-10" quarterly code list into lab_ncd,
// lab_ncd_hcpcs and lab_ncd_icd10 (per NCD: covered HCPCS, ICD-10-CM codes that
// support / do not support coverage). Platform admin only.
//
// POST JSON {} or { url }  the server downloads the newest code-list zip linked
//      on the CMS Lab NCDs page.
// POST multipart "file"    the zip (or the coding policy manual PDF, or an
//      xlsx / csv code list) downloaded by hand. Vercel limits the request body
//      to about 4.5 MB; a larger zip loads through the URL form or the GitHub
//      Action (scripts/refresh-reference.mjs, LAB_NCD_FILE=<path>).
export async function POST(request: Request) {
  const auth = await ownerRequest();
  if (!auth.ok) return auth.res;
  const ct = request.headers.get("content-type") || "";
  try {
    let buf: Uint8Array | null = null, fileName: string | null = null, url: string | null = null;
    if (ct.includes("multipart/form-data")) {
      const f = (await request.formData()).get("file");
      if (!f || typeof f === "string") return fail('Attach the CMS Lab NCD code list as "file".');
      fileName = (f as File).name || null;
      buf = new Uint8Array(await (f as File).arrayBuffer());
    } else {
      const body = await request.json().catch(() => ({}));
      if (body?.url && !/^https:\/\/www\.cms\.gov\/[^?#]+\.(zip|pdf|xlsx|csv)$/i.test(String(body.url))) return fail("The url must be a CMS file link (https://www.cms.gov/...zip).");
      url = body?.url ? String(body.url) : null;
    }
    const r = await loadLabNcd(auth.admin, { buf, fileName, url, readSheets: appReadSheets });
    return NextResponse.json({ ok: r.status === "loaded", ...r }, { status: r.status === "loaded" ? 200 : 422 });
  } catch (e: any) {
    return fail(`The Lab NCD code list could not be loaded: ${e?.message || "unknown error"}`, 500);
  }
}
