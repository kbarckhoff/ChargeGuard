"use client";

import { useRef, useState } from "react";
import { readLogoFile } from "@/lib/client-logo";

// Pick a client logo. Shows a preview; the image is shrunk in the browser before
// it is saved (organizations.settings.logo).
export function LogoPicker({ value, onChange, disabled }: { value: string | null; onChange: (v: string | null) => void; disabled?: boolean }) {
  const ref = useRef<HTMLInputElement>(null);
  const [err, setErr] = useState<string | null>(null);
  const pick = async (f: File | undefined) => {
    if (!f) return;
    setErr(null);
    try { onChange(await readLogoFile(f)); } catch (e: any) { setErr(e?.message || "Couldn't read the image"); }
    if (ref.current) ref.current.value = "";
  };
  return (
    <div className="flex items-center gap-3">
      <div className="w-[150px] h-[52px] border border-dashed border-[#cbd5e1] rounded-md grid place-items-center bg-white overflow-hidden shrink-0">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        {value ? <img src={value} alt="Client logo" className="max-w-[140px] max-h-[44px] object-contain" /> : <span className="text-[11px] text-[#94a3b8]">No logo</span>}
      </div>
      <div className="flex flex-col gap-1">
        <div className="flex gap-2">
          <button type="button" disabled={disabled} className="text-[12px] font-semibold text-[#197ff9] hover:underline disabled:opacity-40" onClick={() => ref.current?.click()}>{value ? "Replace" : "Upload logo"}</button>
          {value && <button type="button" disabled={disabled} className="text-[12px] text-[#64748b] hover:underline disabled:opacity-40" onClick={() => onChange(null)}>Remove</button>}
        </div>
        <div className="text-[11px] text-[#64748b]">PNG, JPG or SVG. Shows on the Summary page and the Excel files.</div>
        {err && <div className="text-[11px] text-[#b91c1c]">{err}</div>}
      </div>
      <input ref={ref} type="file" accept="image/png,image/jpeg,image/svg+xml,image/webp" className="hidden" onChange={(e) => pick(e.target.files?.[0])} />
    </div>
  );
}
