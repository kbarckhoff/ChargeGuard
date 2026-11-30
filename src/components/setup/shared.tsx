"use client";

import { PageHead } from "@/components/layout/PageHead";
import { BTN_P, BTN_S } from "./ui";
import type { SetupStepKey } from "./types";

/** Back / Continue footer shared by every step (prototype `.pfoot`). */
export function StepFooter({ prev, next, nextLabel, go, extra }: { prev?: SetupStepKey; next?: SetupStepKey; nextLabel?: string; go: (k: SetupStepKey) => void; extra?: React.ReactNode }) {
  return (
    <div className="shrink-0 flex items-center gap-2.5 px-6 py-3 border-t border-[#e5e9f0] bg-white">
      {prev && <button className={BTN_S} onClick={() => go(prev)}>Back</button>}
      <div className="flex-1" />
      {extra}
      {next && <button className={BTN_P} onClick={() => go(next)}>{nextLabel || "Continue"}</button>}
    </div>
  );
}

/** Scrolling page body with the prototype page head. */
export function StepPage({ title, sub, actions, children, footer, maxWidth }: { title: string; sub?: React.ReactNode; actions?: React.ReactNode; children: React.ReactNode; footer: React.ReactNode; maxWidth?: number }) {
  return (
    <div className="flex-1 min-w-0 flex flex-col min-h-0 bg-[#f4f6f9]">
      <div className="flex-1 overflow-y-auto">
        <PageHead title={title} sub={sub} actions={actions ? <div className="flex gap-2">{actions}</div> : undefined} />
        <div className="px-6 pb-6 flex flex-col gap-4" style={maxWidth ? { maxWidth } : undefined}>{children}</div>
      </div>
      {footer}
    </div>
  );
}

