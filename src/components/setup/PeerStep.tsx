"use client";

import { useState } from "react";
import { Peer } from "@/components/assessment/AssessmentFlow";
import type { StepProps } from "./types";
import { StepFooter } from "./shared";
import { Callout } from "./ui";

// Peer Setup: the existing peer step, unchanged, inside the setup stepper.
// Competitors are saved per engagement (audits.metadata.competitors).
export function PeerStep({ data, go }: StepProps) {
  const [comps, setComps] = useState<{ n: string; c: string }[]>(
    data.competitors && data.competitors.length ? data.competitors : [{ n: "", c: "" }],
  );
  const saveComps = (list: { n: string; c: string }[]) => {
    fetch("/api/audits/competitors", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ auditId: data.auditId, competitors: list }),
    }).catch(() => {});
  };
  return (
    <div className="flex-1 min-w-0 flex flex-col min-h-0 bg-[#f4f6f9]">
      <div className="flex-1 overflow-y-auto">
        <div className="max-w-5xl p-6">
          {data.canManagePeers
            ? <Peer comps={comps} setComps={setComps} saveComps={saveComps} auditId={data.auditId} peerCounts={data.peerCounts} onBack={() => go("review")} />
            : <Callout>Peer Setup is optional. Your account can't add competitor price files; ask an admin for access if you need peer pricing.</Callout>}
        </div>
      </div>
      <StepFooter prev="review" next="run" go={go} />
    </div>
  );
}
