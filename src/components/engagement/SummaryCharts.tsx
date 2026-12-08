"use client";

// Dashboard visuals for the Summary page (Power BI style): dark KPI tiles,
// a gauge, a donut, horizontal bars and a phase waterfall. Plain SVG, no chart
// library. Every number comes from the same opportunity model as the rest of
// the page (src/lib/opportunity.ts).

import { money, type Opportunity } from "@/lib/opportunity";

// One accent (Converge blue) in tints, navy for text and totals, slate greys: the same
// colors as the rest of the product.
export const DASH = {
  ink: "#0F172A", slate: "#334155", muted: "#64748B", rule: "#E5E9F0",
  blue: "#197FF9", blue2: "#5DA4FB", blue3: "#A9CEFD", blue4: "#DCEBFE", track: "#EEF2F7",
  palette: ["#197FF9", "#0F4C9C", "#5DA4FB", "#A9CEFD", "#334155", "#94A3B8", "#DCEBFE"],
};

/** KPI tile: white card, navy value, a thin Converge-blue accent (top row). */
export function KpiTile({ value, label, sub, onClick }: { value: string; label: string; sub?: string; onClick?: () => void }) {
  return (
    <button type="button" onClick={onClick} disabled={!onClick}
      className="relative overflow-hidden rounded-xl bg-white border border-[#E5E9F0] px-5 py-4 text-left shadow-[0_1px_2px_rgba(15,23,42,.04)] disabled:cursor-default enabled:hover:border-[#A9CEFD] transition">
      <span className="absolute left-0 top-0 bottom-0 w-[3px]" style={{ background: DASH.blue }} />
      <div className="text-[12px] font-medium text-[#64748B]">{label}</div>
      <div className="text-[26px] font-bold leading-tight tabular-nums text-[#0F172A] mt-1">{value}</div>
      {sub ? <div className="text-[11px] text-[#94A3B8] mt-0.5">{sub}</div> : null}
    </button>
  );
}

/** Half-circle gauge: expected net against the high case, with the low case marked. */
export function Gauge({ value, low, high }: { value: number; low: number; high: number }) {
  const max = Math.max(high, value, 1);
  const R = 90, cx = 120, cy = 112, w = 30;
  const pt = (f: number, r = R) => { const a = Math.PI * (1 - Math.min(1, Math.max(0, f))); return [cx + r * Math.cos(a), cy - r * Math.sin(a)]; };
  const arc = (f: number) => { const [x, y] = pt(f); return `M ${cx - R} ${cy} A ${R} ${R} 0 0 1 ${x} ${y}`; };
  const [lx1, ly1] = pt(low / max, R - w / 2 - 2), [lx2, ly2] = pt(low / max, R + w / 2 + 2);
  return (
    <svg viewBox="0 0 240 140" className="w-full max-w-[300px]">
      <path d={arc(1)} fill="none" stroke={DASH.track} strokeWidth={w} />
      {value > 0 && <path d={arc(value / max)} fill="none" stroke={DASH.blue} strokeWidth={w} />}
      {low > 0 && <line x1={lx1} y1={ly1} x2={lx2} y2={ly2} stroke={DASH.ink} strokeWidth={2} />}
      <text x={cx} y={cy - 6} textAnchor="middle" fontSize={30} fontWeight={600} fill={DASH.ink}>{money(value)}</text>
      <text x={cx - R} y={cy + 20} textAnchor="middle" fontSize={10} fill={DASH.muted}>$0</text>
      <text x={cx + R} y={cy + 20} textAnchor="middle" fontSize={10} fill={DASH.muted}>{money(max)}</text>
      {low > 0 && <text x={lx2} y={ly2 - 4} textAnchor="middle" fontSize={10} fill={DASH.slate}>{money(low)}</text>}
    </svg>
  );
}

/** Donut with outside labels (share of net). */
export function Donut({ parts }: { parts: { label: string; value: number }[] }) {
  const items = parts.filter((p) => p.value > 0);
  const total = items.reduce((s, p) => s + p.value, 0);
  if (!total) return <div className="text-[12px] text-[#64748b] py-10 text-center">No dollar findings yet.</div>;
  const cx = 150, cy = 95, R = 62, r = 38;
  let a0 = -Math.PI / 2;
  const segs = items.map((p, i) => {
    const a1 = a0 + (p.value / total) * Math.PI * 2;
    const large = a1 - a0 > Math.PI ? 1 : 0;
    const P = (a: number, rr: number) => `${cx + rr * Math.cos(a)} ${cy + rr * Math.sin(a)}`;
    const d = items.length === 1
      ? `M ${cx - R} ${cy} A ${R} ${R} 0 1 1 ${cx + R} ${cy} A ${R} ${R} 0 1 1 ${cx - R} ${cy} M ${cx - r} ${cy} A ${r} ${r} 0 1 0 ${cx + r} ${cy} A ${r} ${r} 0 1 0 ${cx - r} ${cy} Z`
      : `M ${P(a0, R)} A ${R} ${R} 0 ${large} 1 ${P(a1, R)} L ${P(a1, r)} A ${r} ${r} 0 ${large} 0 ${P(a0, r)} Z`;
    const mid = (a0 + a1) / 2;
    const lx = cx + (R + 16) * Math.cos(mid), ly = cy + (R + 16) * Math.sin(mid);
    a0 = a1;
    return { d, color: DASH.palette[i % DASH.palette.length], lx, ly, right: Math.cos(mid) >= 0, p };
  });
  return (
    <svg viewBox="0 0 300 190" className="w-full max-w-[380px]">
      {segs.map((s) => <path key={s.p.label} d={s.d} fill={s.color} fillRule="evenodd" />)}
      {segs.map((s) => (
        <g key={`l-${s.p.label}`}>
          <text x={s.lx} y={s.ly - 2} textAnchor={s.right ? "start" : "end"} fontSize={10} fill={DASH.slate}>{s.p.label}</text>
          <text x={s.lx} y={s.ly + 10} textAnchor={s.right ? "start" : "end"} fontSize={10} fill={DASH.muted}>{((s.p.value / total) * 100).toFixed(1)}%</text>
        </g>
      ))}
    </svg>
  );
}

/** Horizontal bars with value labels (e.g. net by owning department). */
export function HBars({ rows, onClick }: { rows: { label: string; value: number }[]; onClick?: (label: string) => void }) {
  const list = rows.filter((r) => r.value > 0);
  if (!list.length) return <div className="text-[12px] text-[#64748b] py-10 text-center">Nothing yet.</div>;
  const max = Math.max(...list.map((r) => r.value), 1);
  return (
    <div className="flex flex-col gap-2 py-1">
      {list.map((r) => (
        <button key={r.label} type="button" onClick={onClick ? () => onClick(r.label) : undefined}
          className="grid grid-cols-[150px_1fr_72px] items-center gap-2 text-left group" disabled={!onClick}>
          <span className="text-[12px] text-[#334155] text-right truncate" title={r.label}>{r.label}</span>
          <span className="h-[18px] rounded-sm overflow-hidden" style={{ background: DASH.track }}>
            <span className="block h-full rounded-sm group-enabled:group-hover:brightness-110" style={{ width: `${Math.max(2, (r.value / max) * 100)}%`, background: DASH.blue }} />
          </span>
          <span className="text-[12px] tabular-nums text-[#0F172A]">{money(r.value)}</span>
        </button>
      ))}
    </div>
  );
}

/** Waterfall: each phase adds to the running total, ending on the expected net (with the low-high band). */
export function PhaseWaterfall({ opp }: { opp: Opportunity }) {
  const H = 180, bw = 92, gap = 26, top = 26;
  const max = Math.max(opp.highRecurring, opp.netRecurring, 1) * 1.08;
  const y = (v: number) => top + H - (v / max) * H;
  let x = 20, run = 0;
  const bars = opp.phases.map((p, i) => {
    const y1 = y(run + p.net), y0 = y(run);
    const el = (
      <g key={p.p}>
        <rect x={x} y={y1} width={bw} height={Math.max(y0 - y1, p.net > 0 ? 1.5 : 0)} rx={3} fill={i % 2 ? DASH.blue3 : DASH.blue2} />
        <text x={x + bw / 2} y={y1 - 6} textAnchor="middle" fontSize={12} fontWeight={600} fill={DASH.ink}>{money(p.net)}</text>
        <text x={x + bw / 2} y={top + H + 18} textAnchor="middle" fontSize={11} fill={DASH.slate}>Phase {p.p}</text>
        <text x={x + bw / 2} y={top + H + 32} textAnchor="middle" fontSize={10} fill="#94A3B8">{p.name}</text>
        {i < opp.phases.length - 1 && <line x1={x + bw} y1={y1} x2={x + bw + gap} y2={y1} stroke="#CBD5E1" strokeDasharray="3 3" />}
      </g>
    );
    run += p.net; x += bw + gap;
    return el;
  });
  const yt = y(opp.netRecurring);
  return (
    <svg viewBox={`0 0 ${x + bw + 20} ${top + H + 44}`} className="w-full" preserveAspectRatio="xMidYMid meet">
      <line x1={10} y1={top + H} x2={x + bw + 10} y2={top + H} stroke="#CBD5E1" />
      {bars}
      <rect x={x} y={yt} width={bw} height={top + H - yt} rx={3} fill={DASH.ink} />
      {opp.netRecurring > 0 && opp.highRecurring > opp.lowRecurring && (
        <line x1={x + bw / 2} y1={y(opp.highRecurring)} x2={x + bw / 2} y2={y(opp.lowRecurring)} stroke={top + H - yt > 10 ? "#fff" : DASH.ink} strokeWidth={2} />
      )}
      <text x={x + bw / 2} y={yt - 6} textAnchor="middle" fontSize={12} fontWeight={700} fill={DASH.ink}>{money(opp.netRecurring)}</text>
      <text x={x + bw / 2} y={top + H + 18} textAnchor="middle" fontSize={11} fill={DASH.slate}>Net recurring</text>
      <text x={x + bw / 2} y={top + H + 32} textAnchor="middle" fontSize={10} fill="#94A3B8">per year</text>
    </svg>
  );
}

/** Dashboard panel: white card with a title and a caption line. */
export function Panel({ title, cap, right, children, className = "" }: { title: string; cap?: string; right?: React.ReactNode; children: React.ReactNode; className?: string }) {
  return (
    <div className={`bg-white rounded-xl border border-[#E5E9F0] shadow-[0_1px_2px_rgba(15,23,42,.04)] ${className}`}>
      <div className="flex items-start gap-3 px-5 pt-4">
        <div className="flex-1">
          <div className="text-[15px] font-semibold text-[#0F172A]">{title}</div>
          {cap ? <div className="text-[12px] text-[#64748B] mt-0.5">{cap}</div> : null}
        </div>
        {right}
      </div>
      <div className="px-5 pb-4 pt-2">{children}</div>
    </div>
  );
}
