// ─── Server-driven scan runs ─────────────────────────────────
// A run is a chain of steps (scan-jobs.ts). The Run page used to drive the chain from the browser, so a run
// paused when the page closed. Now the server drives it: starting a run kicks /api/scan-jobs/<id>/advance,
// and each advance call answers at once, does one step after its response (next/server after()), then kicks
// the next one only when it runs out of time (see the advance route).
// The page still calls /step while it is open; the job lease makes sure only one request works at a time,
// and a request that finds the lease taken just waits and tries again, so the chain never stops while the
// job is active.

import { createHash } from "crypto";

/** Shared secret for the internal advance call, derived from the service key (never sent to a browser). */
export function advanceToken(): string {
  return createHash("sha256").update(`converge-scan-advance:${process.env.SUPABASE_SERVICE_ROLE_KEY || ""}`).digest("hex");
}

/** The deployment's own origin for the self-call (the request's origin, else the Vercel URL). */
export function originOf(request: Request): string {
  try { return new URL(request.url).origin; } catch { /* fall through */ }
  const v = process.env.VERCEL_URL;
  return v ? `https://${v}` : "http://localhost:3000";
}

/**
 * Kick the next step. The advance route answers at once and does its step after the response, so this only
 * waits for the acknowledgement. Errors are swallowed; the page (if open) or the next kick carries on.
 */
export async function kickAdvance(origin: string, jobId: string, opts: { delayMs?: number; attempt?: number; errors?: number } = {}): Promise<void> {
  if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 20_000);
  try {
    await fetch(`${origin}/api/scan-jobs/${jobId}/advance?attempt=${opts.attempt ?? 0}&errors=${opts.errors ?? 0}`, {
      method: "POST", headers: { "x-converge-advance": advanceToken() }, signal: ctl.signal, cache: "no-store",
    });
  } catch { /* ignore */ } finally { clearTimeout(t); }
}
