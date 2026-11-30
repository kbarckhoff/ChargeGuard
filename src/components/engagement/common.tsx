"use client";

import Link from "next/link";
import { Callout } from "@/components/setup/ui";

// Shared bits for Summary, Workbooks, Reports and History.

export function NoEngagement({ what }: { what: string }) {
  return (
    <div className="px-6 pb-6">
      <Callout>No engagement for this client yet, so there is nothing to show on {what}. <Link className="text-[#197ff9] hover:underline" href="/portfolio?start=1">Start an engagement</Link></Callout>
    </div>
  );
}

export function MigrationNote() {
  return (
    <Callout tone="att">
      The database update for this page hasn&apos;t been run yet. Run <span className="font-mono">supabase-greg-model-migration.sql</span> in Supabase, then reload. Until then this page can&apos;t read workbooks, client statuses or history.
    </Callout>
  );
}

export function LockedNote() {
  return <Callout icon="🔒">This engagement is completed and locked. Everything here is read-only. Downloads still work.</Callout>;
}

/** Download a file from a route; returns an error message or null. */
export async function download(url: string, fallbackName = "download.xlsx"): Promise<string | null> {
  try {
    const res = await fetch(url);
    if (!res.ok) {
      const j = await res.json().catch(() => null);
      return j?.error || `Download failed (${res.status})`;
    }
    const blob = await res.blob();
    const cd = res.headers.get("Content-Disposition") || "";
    const name = /filename="([^"]+)"/.exec(cd)?.[1] || fallbackName;
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    return null;
  } catch (e: any) {
    return e?.message || "Download failed";
  }
}

export async function postJson(url: string, body: unknown): Promise<{ ok: boolean; data: any; error?: string }> {
  try {
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, data, error: data?.error || `Request failed (${res.status})` };
    return { ok: true, data };
  } catch (e: any) {
    return { ok: false, data: null, error: e?.message || "Request failed" };
  }
}

export function Toast({ msg, onClose }: { msg: string | null; onClose: () => void }) {
  if (!msg) return null;
  return (
    <div className="fixed bottom-5 left-1/2 -translate-x-1/2 z-[60] bg-[#0f172a] text-white text-[13px] rounded-lg px-4 py-2.5 shadow-lg flex items-center gap-3">
      <span>{msg}</span>
      <button className="text-[#94a3b8] hover:text-white" onClick={onClose} aria-label="Dismiss">✕</button>
    </div>
  );
}

export const NAVY_CELL = "font-semibold text-[#0f172a]";
