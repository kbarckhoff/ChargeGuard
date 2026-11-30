// Page header used across the Greg-model screens: one focal title, an optional
// subtitle, and actions on the right (prototype `.ph`).
export function PageHead({ title, sub, actions }: { title: string; sub?: React.ReactNode; actions?: React.ReactNode }) {
  return (
    <div className="flex items-end gap-3 px-6 pt-5 pb-3.5 shrink-0">
      <div className="flex flex-col gap-0.5 min-w-0">
        <h1 className="text-[20px] font-bold text-[#0f172a] tracking-[-0.01em]">{title}</h1>
        {sub && <div className="text-[13px] text-[#64748b]">{sub}</div>}
      </div>
      <div className="flex-1" />
      {actions}
    </div>
  );
}

/** Stand-in for screens that later phases build out. */
export function ComingSoon({ title, sub }: { title: string; sub?: string }) {
  return (
    <div className="flex-1 overflow-y-auto bg-[#f4f6f9]">
      <PageHead title={title} sub={sub} />
      <div className="px-6 pb-6">
        <div className="bg-white border border-[#e5e9f0] rounded-lg px-4 py-3 text-[13px] text-[#475569]">Coming in this build.</div>
      </div>
    </div>
  );
}
