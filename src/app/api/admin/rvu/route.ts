import { NextResponse } from "next/server";
import { fail, ownerRequest } from "@/lib/route-helpers";
import { downloadCurrentRvuZip, loadRvuZip } from "@/lib/rvu-loader";

export const runtime = "nodejs";
export const maxDuration = 300;

// Load the CMS PFS Relative Value zip (RVU<yy><A-D>) into cms_reference (RVU
// components, conversion factor, national amounts) and cms_gpci (localities).
// Platform admin only.
//
// POST JSON { url?: string, only?: ["mpfs"|"gpci"] }
//      the server downloads the zip (default: the newest release in effect on
//      the CMS "PFS Relative Value Files" page) and loads it.
// POST multipart "file" = the RVU zip
//      for a file downloaded by hand. Hosted on Vercel the request body is
//      limited to about 4.5 MB, so the full zip (about 6 MB) is better loaded
//      with the URL form or the GitHub Action (scripts/refresh-reference.mjs,
//      RVU_ZIP=<path> for a local file).
export async function POST(request: Request) {
  const auth = await ownerRequest();
  if (!auth.ok) return auth.res;
  const ct = request.headers.get("content-type") || "";
  try {
    let buf: Buffer, url: string | null = null, fileName: string | null = null;
    let only: ("mpfs" | "gpci")[] | undefined;
    if (ct.includes("multipart/form-data")) {
      const form = await request.formData();
      const f = form.get("file");
      if (!f || typeof f === "string") return fail('Attach the CMS RVU zip as "file".');
      fileName = (f as File).name || null;
      buf = Buffer.from(await (f as File).arrayBuffer());
    } else {
      const body = await request.json().catch(() => ({}));
      if (body.url && !/^https:\/\/www\.cms\.gov\/files\/zip\/[^?#]+\.zip$/i.test(String(body.url))) return fail("The url must be a CMS zip link (https://www.cms.gov/files/zip/...zip).");
      const d = await downloadCurrentRvuZip({ url: body.url ? String(body.url) : null });
      buf = d.buf; url = d.url;
      if (Array.isArray(body.only)) only = body.only.filter((k: any) => k === "mpfs" || k === "gpci");
    }
    if (!(buf.length > 4 && buf[0] === 0x50 && buf[1] === 0x4b)) return fail("That is not a zip file. Upload the RVU zip from the CMS PFS Relative Value Files page.");
    const r = await loadRvuZip(auth.admin, buf, { sourceUrl: url, fileName, only });
    const ok = r.mpfs.status !== "failed" && r.gpci.status !== "failed";
    return NextResponse.json({ ok, ...r }, { status: ok ? 200 : 422 });
  } catch (e: any) {
    return fail(`The RVU file could not be loaded: ${e?.message || "unknown error"}`, 500);
  }
}
