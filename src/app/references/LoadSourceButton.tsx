"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { RefreshCw } from "lucide-react";

// Platform-admin "Refresh now" / "Load now" for one reference source. Every
// card on the References page uses this same button and the same route
// (POST /api/admin/reference-refresh { key }), which runs the loader the cron
// uses for that source. Long loads answer "partial" with a progress label; the
// button keeps calling until the load finishes, showing the progress. Any
// error, a non-2xx answer or a timeout ends the run with the message on the card.
const ROUTE = "/api/admin/reference-refresh";
const CALL_TIMEOUT_MS = 75_000;   // the server stops at 60 s; this catches a call that never answers
const MAX_CALLS = 60;

type Msg = { tone: "ok" | "warn" | "error"; text: string };

async function readAnswer(res: Response): Promise<{ json: any; text: string }> {
  const text = await res.text().catch(() => "");
  try { return { json: JSON.parse(text), text }; } catch { return { json: null, text }; }
}

/** Plain-language text for a failed call (Vercel timeouts answer with a plain-text or HTML page, not JSON). */
function failureText(status: number, json: any, text: string): string {
  if (json?.error) return String(json.error);
  if (json?.problems?.length) return json.problems.join("; ");
  if (status === 504 || /FUNCTION_INVOCATION_TIMEOUT|timed? ?out/i.test(text)) return "The server ran out of time (60 second limit) before answering. Progress that was saved is kept; press the button again to continue.";
  if (status === 401) return "Your session has ended. Sign in again and retry.";
  if (status === 403) return "Only an admin can refresh reference data.";
  const snippet = text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 160);
  return `The server answered HTTP ${status}${snippet ? `: ${snippet}` : ""}. The last good data is still in use.`;
}

export default function LoadSourceButton({ sourceKey, label = "Refresh now" }: { sourceKey: string; label?: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<string | null>(null);
  const [msg, setMsg] = useState<Msg | null>(null);

  async function run() {
    setBusy(true); setMsg(null); setProgress(null);
    try {
      for (let call = 0; call < MAX_CALLS; call++) {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), CALL_TIMEOUT_MS);
        let res: Response;
        try {
          res = await fetch(ROUTE, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ key: sourceKey }), signal: ctl.signal });
        } catch (e: any) {
          setMsg({ tone: "error", text: e?.name === "AbortError" ? `No answer from the server after ${CALL_TIMEOUT_MS / 1000} seconds. Saved progress is kept; press the button again to continue.` : (e?.message || "The request failed.") });
          return;
        } finally { clearTimeout(timer); }
        const { json, text } = await readAnswer(res);
        if (res.status === 202 && json?.status === "partial") {
          setProgress(json.progress?.label || "Loading, still working");
          continue;
        }
        if (res.ok && json?.status === "loaded") {
          const extra = [...(json.problems || []), ...(json.notes || [])].filter(Boolean);
          const head = `Loaded ${Number(json.rows || 0).toLocaleString()} rows${json.vintage ? ` (${json.vintage})` : ""}.`;
          setMsg({ tone: (json.problems || []).length ? "warn" : "ok", text: extra.length ? `${head} ${extra.join("; ")}` : head });
          router.refresh();
          return;
        }
        setMsg({ tone: "error", text: failureText(res.status, json, text) });
        return;
      }
      setMsg({ tone: "warn", text: "Still loading after many rounds. Saved progress is kept; press the button again to continue." });
    } finally {
      setBusy(false); setProgress(null);
    }
  }

  const tone = msg?.tone === "ok" ? "text-[#067647] bg-[#e7f7ef] border-[#c6ecd9]" : msg?.tone === "warn" ? "text-[#8a5a1a] bg-[#fef4e6] border-[#f6dfbd]" : "text-[#b42318] bg-[#fdeceb] border-[#f7cfcb]";
  return (
    <div className="mt-3">
      <button type="button" onClick={run} disabled={busy}
        className="inline-flex items-center gap-1 rounded-md bg-[#197FF9] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-[#156fdc] disabled:opacity-60">
        <RefreshCw size={11} className={busy ? "animate-spin" : ""} /> {busy ? "Loading..." : label}
      </button>
      {busy && progress && <div className="mt-1.5 text-[11px] text-[#475569]">{progress}</div>}
      {msg && <div className={`mt-1.5 text-[11px] rounded px-2 py-1 border ${tone}`}>{msg.text}</div>}
    </div>
  );
}
