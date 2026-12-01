"use client";

import { AlertCircle, AlertTriangle, CheckCircle2, Info, Lock } from "lucide-react";

// Small building blocks for the Setup screens, matching the prototype tokens
// (proto_head.html): neutrals + navy, brand blue only for actions and active,
// green done, amber needs attention, red real errors.

export { BTN_P, BTN_S, INPUT, Field } from "@/components/portfolio/ui";
export const BTN_SM = "rounded-md px-2.5 py-[5px] text-[12px] font-semibold bg-white text-[#0f172a] border border-[#cbd5e1] hover:border-[#94a3b8] disabled:opacity-45 whitespace-nowrap";
export const LINK = "text-[#197ff9] hover:underline cursor-pointer";
export const TH = "text-left text-[11px] font-semibold uppercase tracking-[.04em] text-[#64748b] px-4 py-2.5 border-b border-[#e5e9f0] bg-[#f8fafc] whitespace-nowrap";
export const TD = "px-4 py-2.5 border-b border-[#e5e9f0] text-[13px] text-[#1e293b] align-top";

export type Tone = "done" | "att" | "err" | "open";
const DOT: Record<Tone, string> = { done: "#15803d", att: "#b45309", err: "#b91c1c", open: "#94a3b8" };

/** Status chip: a colored dot plus text (prototype `.chip`). */
export function Chip({ tone, children }: { tone: Tone; children?: React.ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1.5 text-[12px] text-[#1e293b] whitespace-nowrap">
      <i className="w-[7px] h-[7px] rounded-full inline-block shrink-0" style={{ background: DOT[tone] }} />
      {children}
    </span>
  );
}

/** Neutral tag (prototype `.tag`). Categories are never colored. */
export function Tag({ children }: { children: React.ReactNode }) {
  return <span className="inline-block border border-[#e5e9f0] bg-[#f8fafc] text-[#475569] rounded px-[7px] py-px text-[11px] font-medium whitespace-nowrap">{children}</span>;
}

export function Card({ title, cap, right, children, className = "" }: { title?: React.ReactNode; cap?: React.ReactNode; right?: React.ReactNode; children?: React.ReactNode; className?: string }) {
  return (
    <div className={`bg-white border border-[#e5e9f0] rounded-lg ${className}`}>
      {(title || right) && (
        <div className="flex items-center gap-3 px-4 py-3 border-b border-[#e5e9f0]">
          {title && <div className="text-[14px] font-semibold text-[#0f172a]">{title}</div>}
          {cap && <span className="text-[12px] text-[#64748b]">{cap}</span>}
          <div className="flex-1" />
          {right}
        </div>
      )}
      {children}
    </div>
  );
}

export function Kpi({ label, value, band, onClick, children }: { label: string; value: React.ReactNode; band?: React.ReactNode; onClick?: () => void; children?: React.ReactNode }) {
  return (
    <div onClick={onClick} className={`bg-white border border-[#e5e9f0] rounded-lg px-4 py-3.5 ${onClick ? "cursor-pointer hover:border-[#94a3b8]" : ""}`}>
      <div className="text-[12px] text-[#64748b]">{label}</div>
      <div className="text-[22px] font-bold text-[#0f172a] mt-1 tabular-nums">{value}</div>
      {band && <div className="text-[11px] text-[#64748b] mt-1">{band}</div>}
      {children}
    </div>
  );
}

export function Progress({ pct }: { pct: number }) {
  return (
    <div className="h-1.5 rounded-full bg-[#e5e9f0] overflow-hidden mt-2">
      <i className="block h-full bg-[#0f172a]" style={{ width: `${Math.max(0, Math.min(100, pct))}%` }} />
    </div>
  );
}

export type CalloutIcon = "lock" | "info" | "att" | "ok" | "err";
const CALLOUT_ICON = { lock: Lock, info: Info, att: AlertTriangle, ok: CheckCircle2, err: AlertCircle } as const;

// Every callout uses the same line-icon set (lucide, 15 px, 1.75 stroke), never emoji.
export function Callout({ tone, icon, children }: { tone?: "att" | "ok" | "err"; icon?: CalloutIcon; children: React.ReactNode }) {
  const cls = tone === "att" ? "bg-[#fff7e6] border-[#fde7c2] text-[#7c2d12]"
    : tone === "ok" ? "bg-[#ecfdf3] border-[#c7eed6] text-[#14532d]"
    : tone === "err" ? "bg-[#fef2f2] border-[#fbd5d5] text-[#7f1d1d]"
    : "bg-[#f8fafc] border-[#e5e9f0] text-[#475569]";
  const Icon = CALLOUT_ICON[icon ?? (tone ?? "info")];
  return (
    <div className={`rounded-lg px-3.5 py-3 text-[13px] flex gap-2.5 items-start border ${cls}`}>
      <Icon size={15} strokeWidth={1.75} className="shrink-0 mt-[2px]" aria-hidden />
      <div className="min-w-0">{children}</div>
    </div>
  );
}

export function Toggle({ on, onClick, disabled, label }: { on: boolean; onClick?: () => void; disabled?: boolean; label?: string }) {
  return (
    <button type="button" aria-pressed={on} aria-label={label} onClick={onClick} disabled={disabled}
      className={`relative w-[30px] h-[18px] rounded-full shrink-0 transition-colors ${on ? "bg-[#197ff9]" : "bg-[#cbd5e1]"} ${disabled ? "opacity-50 cursor-not-allowed" : "cursor-pointer"}`}>
      <span className={`absolute top-[2px] w-[14px] h-[14px] rounded-full bg-white shadow transition-all ${on ? "left-[14px]" : "left-[2px]"}`} />
    </button>
  );
}
