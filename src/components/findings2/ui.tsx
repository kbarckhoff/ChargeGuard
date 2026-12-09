"use client";

// Small presentational pieces for the Findings page, matching the prototype
// (proto_head.html): spreadsheet grid, chips, priority glyph, icons, buttons.

import type { ReactNode } from "react";
import { STATUS_DOT, STATUS_LABEL, normStatus } from "./lib";

/** Scoped styles for the spreadsheet grid (.f2ss) and a few prototype primitives. */
export function F2Styles() {
  return (
    <style>{`
.f2ss{border-collapse:collapse;width:100%;font-size:12px;background:#fff}
.f2ss th{background:#F1F5F9;border:1px solid #CBD5E1;padding:6px 8px;text-align:left;font-weight:600;color:#1E293B;white-space:nowrap;position:sticky;top:0;z-index:2}
.f2ss th.r,.f2ss td.r{text-align:right}
.f2ss td{border:1px solid #E8ECF2;padding:4px 8px;white-space:nowrap;height:27px;max-width:280px;overflow:hidden;text-overflow:ellipsis;color:#1E293B}
.f2ss tbody tr:nth-child(even) td{background:#F6F8FB}
.f2ss tbody tr{cursor:pointer}
.f2ss tbody tr:hover td{background:#EEF5FF}
.f2ss tbody tr.sel td{background:#DCEBFF}
.f2ss td.mono,.f2ss th .mono,.f2mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px}
.f2ss td.num{font-variant-numeric:tabular-nums}
.f2ss .cm{color:#94A3B8;margin-left:6px;cursor:pointer;font-weight:700;padding:0 2px}
.f2ss .cm:hover{color:#0F172A}
.f2chk{width:15px;height:15px;border:1.5px solid #CBD5E1;border-radius:4px;display:inline-block;vertical-align:middle;background:#fff;flex:none}
.f2chk.on{background:#197FF9;border-color:#197FF9;background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath d='m6 12 4 4 8-9' stroke='white' stroke-width='3' fill='none' stroke-linecap='round'/%3E%3C/svg%3E");background-size:12px;background-position:center;background-repeat:no-repeat}
.f2chk.part{background:#197FF9;border-color:#197FF9;background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath d='M6 12h12' stroke='white' stroke-width='3' fill='none' stroke-linecap='round'/%3E%3C/svg%3E");background-size:12px;background-position:center;background-repeat:no-repeat}
.f2toggle{margin-right:8px;width:30px;height:18px;border-radius:9px;background:#CBD5E1;position:relative;display:inline-block;vertical-align:middle;cursor:pointer;flex:none}
.f2toggle::after{content:"";position:absolute;left:2px;top:2px;width:14px;height:14px;border-radius:50%;background:#fff;transition:.15s;box-shadow:0 1px 2px rgba(0,0,0,.2)}
.f2toggle.on{background:#197FF9}.f2toggle.on::after{left:14px}
.f2field label{display:block;font-size:12px;font-weight:600;color:#475569;margin-bottom:5px}
.f2input{width:100%;border:1px solid #CBD5E1;border-radius:6px;padding:7px 10px;background:#fff;font:inherit;font-size:13px;color:#1E293B}
.f2input:focus{outline:2px solid #197FF9;outline-offset:-1px}
.f2hint{font-size:11px;color:#64748B;margin-top:4px}
.f2btn{border-radius:6px;padding:7px 14px;font-weight:600;border:1px solid transparent;white-space:nowrap;line-height:1.2;font-size:13px}
.f2btn.sm{padding:5px 10px;font-size:12px}
.f2btn.p{background:#197FF9;color:#fff}.f2btn.p:hover{background:#0A6CFF}
.f2btn.s{background:#fff;color:#0F172A;border-color:#CBD5E1}.f2btn.s:hover{border-color:#94A3B8}
.f2btn.t{background:none;color:#197FF9;padding-left:6px;padding-right:6px}
.f2btn.sel{background:#0F172A;color:#fff;border-color:#0F172A}
.f2btn:disabled{opacity:.45;cursor:not-allowed}
.f2callout{border-radius:8px;padding:12px 14px;font-size:13px;display:flex;gap:10px;align-items:flex-start;border:1px solid #E5E9F0;background:#F8FAFC;color:#475569}
.f2callout.att{background:#FFF7E6;border-color:#FDE7C2;color:#7C2D12}
.f2callout.ok{background:#ECFDF3;border-color:#C7EED6;color:#14532D}
.f2callout.err{background:#FEF2F2;border-color:#FBD5D5;color:#7F1D1D}
.f2callout .ic{flex:none;display:inline-flex;margin-top:2px}
.f2icons{display:inline-flex;align-items:center;gap:4px;vertical-align:middle}
.f2icons .slot{width:14px;height:14px;display:inline-flex;align-items:center;justify-content:center;flex:none}
.f2icons svg{display:block}
.f2kv{display:grid;grid-template-columns:120px 1fr;gap:8px 12px;font-size:13px}
.f2kv dt{color:#64748B}
.f2lbl{font-size:11px;font-weight:600;color:#475569;text-transform:uppercase;letter-spacing:.04em}
.f2tab{padding:8px 12px;border:0;background:none;color:#475569;border-bottom:2px solid transparent;white-space:nowrap;font-size:13px}
.f2tab:hover{color:#0F172A}
.f2tab.on{color:#0F172A;font-weight:600;border-bottom-color:#197FF9}
.f2pager a,.f2pager button.nav{color:#64748B;font-size:13px;cursor:pointer;background:none;border:0;padding:0 2px;display:inline-flex;align-items:center}
.f2pager button.nav:disabled{opacity:.35;cursor:default}
.f2pager .pg{width:46px;padding:3px 6px;border:1px solid #CBD5E1;border-radius:4px;text-align:center;font-size:12px}
.f2tag{display:inline-flex;align-items:center;gap:4px;border:1px solid #E5E9F0;background:#F8FAFC;color:#475569;border-radius:4px;padding:1px 7px;font-size:11px;font-weight:500;white-space:nowrap}
`}</style>
  );
}

const DOT: Record<string, string> = {
  prog: "bg-[#197FF9]",
  wait: "bg-[#94A3B8]",
  att: "bg-[#B45309]",
  done: "bg-[#15803D]",
  closed: "bg-[#CBD5E1]",
  open: "bg-white border-[1.5px] border-[#94A3B8]",
};

export function StatusChip({ status }: { status: string | null | undefined }) {
  const s = normStatus(status);
  return (
    <span className="inline-flex items-center gap-1.5 text-[12px] text-[#1E293B] whitespace-nowrap">
      <i className={`w-[7px] h-[7px] rounded-full inline-block flex-none ${DOT[STATUS_DOT[s]]}`} />
      {STATUS_LABEL[s]}
    </span>
  );
}

export function Prio({ p }: { p: "High" | "Medium" | "Low" }) {
  const n = p === "High" ? 3 : p === "Medium" ? 2 : 1;
  return (
    <span className="inline-flex items-center">
      <span className="inline-flex items-end gap-[2px] h-[12px] mr-1.5">
        {[5, 8, 11].map((h, i) => <b key={i} className={`w-[3px] rounded-[1px] block ${i < n ? "bg-[#0F172A]" : "bg-[#CBD5E1]"}`} style={{ height: h }} />)}
      </span>
      {p}
    </span>
  );
}

export function Info({ text }: { text: string }) {
  return (
    <span title={text} className="inline-grid place-items-center w-[15px] h-[15px] rounded-full border border-[#94A3B8] text-[#64748B] text-[10px] font-bold cursor-help align-[1px] ml-1">i</span>
  );
}

export const Ico = {
  flag: (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-label="Findings"><path d="M5 21V4m0 0h11l-2 4 2 4H5" stroke="#0F172A" strokeWidth="2" strokeLinejoin="round" /></svg>
  ),
  note: (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-label="Note"><path d="M4 5h16v11H9l-5 4V5z" stroke="#475569" strokeWidth="2" strokeLinejoin="round" /></svg>
  ),
  check: (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-label="Resolved"><path d="m5 12 4 4 10-10" stroke="#15803D" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
  ),
  lock: (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-label="Internal only"><rect x="5" y="11" width="14" height="9" rx="2" stroke="#94A3B8" strokeWidth="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3" stroke="#94A3B8" strokeWidth="2" /></svg>
  ),
};

export function Chk({ on, part, onClick, label }: { on: boolean; part?: boolean; onClick?: (e: React.MouseEvent) => void; label?: string }) {
  return (
    <span role="checkbox" aria-checked={on} aria-label={label} tabIndex={0} className={`f2chk ${on ? "on" : part ? "part" : ""}`}
      onClick={onClick} onKeyDown={(e) => { if ((e.key === " " || e.key === "Enter") && onClick) { e.preventDefault(); onClick(e as any); } }} />
  );
}

export function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="f2field">
      <label>{label}</label>
      {children}
      {hint ? <div className="f2hint">{hint}</div> : null}
    </div>
  );
}

export function Toast({ msg }: { msg: string | null }) {
  if (!msg) return null;
  return (
    <div className="fixed bottom-[22px] left-1/2 -translate-x-1/2 bg-[#0F172A] text-white rounded-lg px-4 py-2.5 font-semibold z-[70] shadow-[0_10px_30px_rgba(0,0,0,.25)] text-[13px]">
      {msg}
    </div>
  );
}
