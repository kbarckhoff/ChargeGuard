"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { RefreshCw } from "lucide-react";

// Platform-admin trigger: the server downloads the newest CMS release for one
// source, validates it, and stores it (same checks as the scheduled refresh).
// Non-admins get the route's "Only an admin can do this." message.
export default function LoadSourceButton({ route, label = "Load now" }: { route: string; label?: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  async function run() {
    setBusy(true); setMsg(null);
    try {
      const res = await fetch(route, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      const j = await res.json().catch(() => ({}));
      if (res.ok && j.status === "loaded") {
        const partly = (j.problems || []).length ? ` Some parts did not load: ${j.problems.join("; ")}` : "";
        setMsg({ ok: !partly, text: `Loaded ${Number(j.rows || 0).toLocaleString()} rows${j.vintage ? ` (${j.vintage})` : ""}.${partly}` });
        router.refresh();
      } else {
        setMsg({ ok: false, text: j.error || (j.problems || []).join("; ") || `Not loaded (HTTP ${res.status}). The last good data is still in use.` });
      }
    } catch (e: any) {
      setMsg({ ok: false, text: e?.message || "The request failed." });
    } finally { setBusy(false); }
  }

  return (
    <div className="mt-2">
      <button type="button" onClick={run} disabled={busy}
        className="inline-flex items-center gap-1 rounded-md bg-[#197FF9] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-[#156fdc] disabled:opacity-60">
        <RefreshCw size={11} className={busy ? "animate-spin" : ""} /> {busy ? "Loading..." : label}
      </button>
      {msg && (
        <div className={`mt-1.5 text-[11px] rounded px-2 py-1 border ${msg.ok ? "text-[#067647] bg-[#e7f7ef] border-[#c6ecd9]" : "text-[#8a5a1a] bg-[#fef4e6] border-[#f6dfbd]"}`}>{msg.text}</div>
      )}
    </div>
  );
}
