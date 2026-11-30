"use client";

import { useState } from "react";
import { BTN_S } from "@/components/setup/ui";
import { Toast, download } from "@/components/engagement/common";

export function DownloadButton({ url, label, disabled }: { url: string; label: string; disabled?: boolean }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  return (
    <>
      <button className={BTN_S} disabled={disabled || busy} onClick={async () => {
        setBusy(true);
        const err = await download(url);
        setBusy(false);
        if (err) { setMsg(err); setTimeout(() => setMsg(null), 6000); }
      }}>{busy ? "Preparing…" : label}</button>
      <Toast msg={msg} onClose={() => setMsg(null)} />
    </>
  );
}
