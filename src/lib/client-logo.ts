// Client logo: a small PNG/JPEG kept as a data URL in organizations.settings.logo.
// The browser shrinks it before upload, so it stays well under MAX_LOGO_BYTES.
export const MAX_LOGO_BYTES = 400_000;
const DATA_URL = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/=]+)$/;

/** A valid logo data URL, or null. */
export function cleanLogo(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const m = DATA_URL.exec(v.trim());
  if (!m) return null;
  if (Math.floor(m[2].length * 0.75) > MAX_LOGO_BYTES) return null;
  return v.trim();
}

/** The logo split for ExcelJS (wb.addImage), with its pixel size from the PNG/JPEG header. */
export function logoForExcel(v: unknown): { base64: string; extension: "png" | "jpeg"; width: number; height: number } | null {
  const url = cleanLogo(v);
  if (!url) return null;
  const m = DATA_URL.exec(url)!;
  const extension = m[1] as "png" | "jpeg";
  const buf = Buffer.from(m[2], "base64");
  let width = 0, height = 0;
  if (extension === "png" && buf.length > 24) { width = buf.readUInt32BE(16); height = buf.readUInt32BE(20); }
  else {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const marker = buf[i + 1];
      const len = buf.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) { height = buf.readUInt16BE(i + 5); width = buf.readUInt16BE(i + 7); break; }
      i += 2 + len;
    }
  }
  if (!width || !height) { width = 240; height = 80; }
  return { base64: m[2], extension, width, height };
}

/** Fit a logo into a box (pixels), keeping its shape. */
export function fitLogo(w: number, h: number, maxW: number, maxH: number): { width: number; height: number } {
  const k = Math.min(maxW / w, maxH / h, 1);
  return { width: Math.round(w * k), height: Math.round(h * k) };
}

/** Browser only: read an image file and shrink it to at most 600x200 as PNG. */
export async function readLogoFile(file: File): Promise<string> {
  if (!/^image\/(png|jpeg|jpg|svg\+xml|webp|gif)$/.test(file.type)) throw new Error("Use a PNG, JPG or SVG image");
  const src = await new Promise<string>((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result)); r.onerror = () => rej(new Error("Couldn't read the file")); r.readAsDataURL(file); });
  const img = await new Promise<HTMLImageElement>((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error("Couldn't read the image")); i.src = src; });
  const { width, height } = fitLogo(img.naturalWidth || 600, img.naturalHeight || 200, 600, 200);
  const c = document.createElement("canvas");
  c.width = Math.max(1, width); c.height = Math.max(1, height);
  c.getContext("2d")!.drawImage(img, 0, 0, c.width, c.height);
  const out = c.toDataURL("image/png");
  if (cleanLogo(out)) return out;
  // Photographic logos can be too big as PNG: fall back to JPEG on white.
  const j = document.createElement("canvas");
  j.width = c.width; j.height = c.height;
  const g = j.getContext("2d")!;
  g.fillStyle = "#fff"; g.fillRect(0, 0, j.width, j.height); g.drawImage(c, 0, 0);
  const jpg = j.toDataURL("image/jpeg", 0.85);
  if (!cleanLogo(jpg)) throw new Error("That image is too large. Try a smaller logo.");
  return jpg;
}
