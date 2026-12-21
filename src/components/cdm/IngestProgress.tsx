"use client";

import { useEffect, useRef, useState } from "react";

// Upload status under an import tile. "Uploading N of M rows..." becomes a moving bar with the
// percent, elapsed time and an estimate of the time left; other messages show as text with a
// spinner while work is in progress.
const fmt = (ms: number) => { const s = Math.max(0, Math.round(ms / 1000)); const m = Math.floor(s / 60); return m ? `${m} min ${String(s % 60).padStart(2, "0")} s` : `${s} s`; };

export function IngestProgress({ msg }: { msg: string | null }) {
  const [now, setNow] = useState(() => Date.now());
  const started = useRef<number | null>(null);
  const m = msg ? msg.match(/Uploading ([\d,]+) of ([\d,]+) rows/) : null;
  const working = !!msg && /Uploading|Reading|Parsing|Checking|Loading|Saving/i.test(msg) && !/failed|stopped|error|not loaded/i.test(msg);
  if (working && started.current == null) started.current = Date.now();
  if (!working) started.current = null;
  useEffect(() => {
    if (!working) return;
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [working]);
  if (!msg) return null;
  const elapsed = started.current ? now - started.current : 0;
  if (!m) {
    return (
      <p className="text-xs text-[#64748b] mt-1 flex items-center gap-1.5">
        {working && <span className="inline-block h-3 w-3 rounded-full border-2 border-[#197ff9] border-t-transparent animate-spin" aria-hidden />}
        <span>{msg}</span>
        {working && elapsed > 3000 && <span className="tabular-nums">· {fmt(elapsed)}</span>}
      </p>
    );
  }
  const done = Number(m[1].replace(/,/g, "")), total = Number(m[2].replace(/,/g, "")) || 1;
  const pct = Math.min(100, (done / total) * 100);
  const left = pct >= 5 && elapsed > 5000 ? (elapsed * (100 - pct)) / pct : null;
  return (
    <div className="mt-1.5" role="status" aria-live="polite">
      <div className="flex items-baseline gap-2 text-xs text-[#475569]">
        <span className="font-medium text-[#0f172a]">Uploading</span>
        <span className="tabular-nums">{done.toLocaleString("en-US")} of {total.toLocaleString("en-US")} rows</span>
        <span className="tabular-nums font-semibold text-[#197ff9]">{Math.round(pct)}%</span>
        <span className="flex-1" />
        <span className="tabular-nums text-[#64748b]">{fmt(elapsed)}{left != null ? ` · about ${left < 60000 ? `${Math.max(1, Math.round(left / 1000))} s` : `${Math.round(left / 60000)} min`} left` : ""}</span>
      </div>
      <div className="h-1.5 rounded-full bg-[#e5e9f0] overflow-hidden mt-1">
        <i className="block h-full rounded-full bg-[#197ff9] transition-[width] duration-500 ease-out" style={{ width: `${Math.max(2, pct)}%` }} />
      </div>
    </div>
  );
}
