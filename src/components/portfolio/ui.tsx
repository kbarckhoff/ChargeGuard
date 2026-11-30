"use client";

// Small building blocks shared by the Portfolio screen and its modals,
// matching the prototype tokens (proto_head.html).

export const BTN_P = "rounded-md px-3.5 py-[7px] text-[13px] font-semibold bg-[#197ff9] hover:bg-[#0a6cff] text-white disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap";
export const BTN_S = "rounded-md px-3.5 py-[7px] text-[13px] font-semibold bg-white text-[#0f172a] border border-[#cbd5e1] hover:border-[#94a3b8] disabled:opacity-45 whitespace-nowrap";
export const INPUT = "w-full border border-[#cbd5e1] rounded-md px-2.5 py-2 bg-white text-[13px] text-[#1e293b] focus:outline-none focus:ring-2 focus:ring-[#197ff9]/30";

export function Field({ label, hint, optional, children, className = "" }: { label: string; hint?: string; optional?: boolean; children: React.ReactNode; className?: string }) {
  return (
    <div className={className}>
      <label className="block text-[12px] font-semibold text-[#475569] mb-1.5">
        {label} {optional && <span className="font-normal text-[#64748b]">(optional)</span>}
      </label>
      {children}
      {hint && <div className="text-[11px] text-[#64748b] mt-1">{hint}</div>}
    </div>
  );
}

export function Modal({ title, sub, width = 760, onClose, footer, children }: { title: string; sub?: string; width?: number; onClose: () => void; footer: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="fixed inset-0 z-50 bg-[rgba(15,23,42,.32)] grid place-items-center" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="bg-white rounded-xl max-h-[85vh] flex flex-col shadow-[0_24px_60px_rgba(15,23,42,.25)]" style={{ width }}>
        <div className="px-5 pt-[18px] pb-3">
          <div className="text-[15px] font-semibold text-[#0f172a]">{title}</div>
          {sub && <div className="text-[13px] text-[#64748b]">{sub}</div>}
        </div>
        <div className="px-5 pb-4 overflow-y-auto">{children}</div>
        <div className="px-5 py-3.5 border-t border-[#e5e9f0] flex items-center gap-2.5">{footer}</div>
      </div>
    </div>
  );
}

export function Check({ on, onClick }: { on: boolean; onClick?: () => void }) {
  return (
    <button type="button" onClick={onClick} aria-pressed={on}
      className={`w-[15px] h-[15px] rounded-[4px] border-[1.5px] grid place-items-center shrink-0 ${on ? "bg-[#197ff9] border-[#197ff9]" : "bg-white border-[#cbd5e1]"}`}>
      {on && <svg viewBox="0 0 24 24" width="11" height="11"><path d="m6 12 4 4 8-9" stroke="white" strokeWidth="3" fill="none" strokeLinecap="round" /></svg>}
    </button>
  );
}

export function Info({ text }: { text: string }) {
  return <span title={text} className="inline-grid place-items-center w-[15px] h-[15px] rounded-full border border-[#94a3b8] text-[#64748b] text-[10px] font-bold cursor-help ml-1 align-[1px]">i</span>;
}
