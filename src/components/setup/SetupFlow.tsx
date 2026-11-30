"use client";

import { useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { TIERS } from "@/lib/greg-model";
import { Callout } from "./ui";
import { STEPS, type SetupData, type SetupStepKey, type StepProps } from "./types";
import { EngagementStep } from "./EngagementStep";
import { QuestionsStep } from "./QuestionsStep";
import { ImportsStep } from "./ImportsStep";
import { ReviewStep } from "./ReviewStep";
import { PeerStep } from "./PeerStep";
import { RunStep } from "./RunStep";

export function SetupFlow({ data, initialStep }: { data: SetupData; initialStep: SetupStepKey }) {
  const router = useRouter();
  const sp = useSearchParams();
  const [step, setStep] = useState<SetupStepKey>(initialStep);
  const ran = data.findings > 0 || !!data.lastRun;

  const go = (k: SetupStepKey) => {
    setStep(k);
    const q = new URLSearchParams(sp.toString());
    q.set("auditId", data.auditId);
    q.set("step", k);
    router.replace(`/setup?${q.toString()}`, { scroll: false });
  };

  const idx = STEPS.findIndex((s) => s[0] === step);
  const props: StepProps = { data, go };

  return (
    <div className="flex-1 flex min-h-0">
      <nav className="w-[248px] shrink-0 bg-white border-r border-[#e5e9f0] px-[18px] py-[22px] overflow-y-auto">
        <div className="text-[11px] font-semibold uppercase tracking-[.04em] text-[#475569] mb-1.5">{TIERS[data.tier].name}</div>
        <div className="text-[12px] text-[#64748b] mb-3.5">Step {idx + 1} of {STEPS.length}</div>
        {STEPS.map(([k, label, sub], j) => {
          const done = j < idx || (k === "run" && ran);
          const cur = j === idx;
          return (
            <div key={k}>
              {j > 0 && <div className="w-[1.5px] h-3 bg-[#e5e9f0] ml-[11px]" />}
              <button onClick={() => go(k)} className="w-full flex gap-3 py-2 text-left">
                <span className={`w-6 h-6 rounded-full grid place-items-center text-[11px] font-bold shrink-0 border-[1.5px] ${done ? "bg-[#0f172a] border-[#0f172a] text-white" : cur ? "bg-white border-[#197ff9] text-[#197ff9] shadow-[0_0_0_3px_#eef5ff]" : "bg-white border-[#cbd5e1] text-[#64748b]"}`}>
                  {done ? "✓" : j + 1}
                </span>
                <span>
                  <span className={`block text-[13px] font-semibold ${cur ? "text-[#0f172a]" : "text-[#475569]"}`}>{label}</span>
                  <span className="block text-[11px] text-[#64748b]">{sub}</span>
                </span>
              </button>
            </div>
          );
        })}
        {data.locked && (
          <div className="mt-4"><Callout tone="att">This engagement is completed, so setup is read only.</Callout></div>
        )}
      </nav>
      {step === "engagement" && <EngagementStep {...props} />}
      {step === "questions" && <QuestionsStep {...props} />}
      {step === "imports" && <ImportsStep {...props} />}
      {step === "review" && <ReviewStep {...props} />}
      {step === "peer" && <PeerStep {...props} />}
      {step === "run" && <RunStep {...props} />}
    </div>
  );
}
