import { NextResponse } from "next/server";
import { fail, ownerRequest } from "@/lib/route-helpers";
import { loadCliaWaived } from "@/lib/reference-wave4-load";
import { appReadSheets } from "@/lib/reference-wave4";

export const runtime = "nodejs";
export const maxDuration = 60;

// Load the CMS "Tests granted waived status under CLIA" list into
// clia_waived_tests (which codes take modifier QW). Platform admin only.
//
// POST JSON {} or { url }  the server downloads the list (default: the waived-test
//      link on the CMS CLIA test categorization page, else the CMS waivetbl.pdf).
// POST multipart "file"    the list downloaded by hand (pdf, xlsx or csv).
export async function POST(request: Request) {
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
    }
    const r = await loadCliaWaived(auth.admin, { buf, fileName, url, readSheets: appReadSheets });
    return NextResponse.json({ ok: r.status === "loaded", ...r }, { status: r.status === "loaded" ? 200 : 422 });
  } catch (e: any) {
    return fail(`The waived-test list could not be loaded: ${e?.message || "unknown error"}`, 500);
  }
}
