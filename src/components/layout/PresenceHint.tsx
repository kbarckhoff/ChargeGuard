"use client";

import { useEffect, useState } from "react";
import { PRESENCE_POLL_MS, presenceText } from "@/components/findings2/multi-analyst";

// "Also open: <names>" for other analysts on the same engagement in the last
// 2 minutes. Sends a heartbeat on mount and every 60 seconds while the tab is
// visible. Renders nothing when nobody else is there (or before the migration).
export function PresenceHint({ auditId, page }: { auditId: string; page: string }) {
  const [names, setNames] = useState<string[]>([]);

  useEffect(() => {
    let live = true;
    const beat = async () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      try {
        const res = await fetch("/api/findings2/presence", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ auditId, page }) });
        const j = await res.json().catch(() => ({}));
        if (live) setNames(Array.isArray(j.others) ? j.others.map((o: any) => String(o.name || "Another analyst")) : []);
      } catch { /* presence is best effort */ }
    };
    beat();
    const t = window.setInterval(beat, PRESENCE_POLL_MS);
    return () => { live = false; window.clearInterval(t); };
  }, [auditId, page]);

  if (!names.length) return null;
  return (
    <span className="inline-flex items-center gap-1.5 text-[12px] text-[#475569] whitespace-nowrap mr-3 self-center" title="Other analysts with this engagement open in the last 2 minutes. Edits are checked so nobody overwrites someone else's change.">
      <i className="w-[7px] h-[7px] rounded-full bg-[#b45309]" />
      {presenceText(names)}
    </span>
  );
}
