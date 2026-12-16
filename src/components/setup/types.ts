// Setup stepper types and step keys. No "use client": the server page reads
// SETUP_STEP_KEYS to validate ?step=.
import type { Tier } from "@/lib/greg-model";
import type { FacilityType } from "@/lib/rule-catalog";
import type { BlockedRule } from "@/lib/setup-questions";
import type { RuleSourceRow } from "@/lib/setup-rules";

export const SETUP_STEP_KEYS = ["engagement", "questions", "imports", "review", "peer", "run"] as const;
export type SetupStepKey = (typeof SETUP_STEP_KEYS)[number];

export const STEPS: [SetupStepKey, string, string][] = [
  ["engagement", "Engagement", "Tier, facility, period, rules"],
  ["questions", "Setup questions", "Facility facts no file contains"],
  ["imports", "Imports", "Upload the client's files"],
  ["review", "Review Imports", "Period and totals check"],
  ["peer", "Peer Setup", "Competitor prices (optional)"],
  ["run", "Run Analysis", "Scan and build findings"],
];

export type FileCounts = { cdm: number; ru: number; formulary: number; claims_extract: number; item_master: number; gl: number;
  claims_pro?: number; claims_ip?: number; encounters?: number; pbd_sites?: number; contracts?: number; ccr?: number };

export interface SetupData {
  auditId: string;
  clientName: string;
  engagementLabel: string;
  tier: Tier;
  tierSaved: boolean;
  facilityType: FacilityType;
  periodStart: string | null;
  periodEnd: string | null;
  lowVolume: number | null;
  disabledRules: string[];
  facts: Record<string, string>;
  chartSamples: { name: string; size?: number | null; uploaded_at?: string }[];
  counts: FileCounts;
  findings: number;
  lastRun: { at?: string; findings?: number; included?: number; internal_only?: number; excluded?: number; blocked?: number } | null;
  blockedAtLastRun: BlockedRule[] | null;
  peerCounts: Record<string, number>;
  competitors: { n: string; c: string }[] | null;
  canManagePeers: boolean;
  locked: boolean;
  ruleSources: RuleSourceRow[] | null;
  references: { key: string; vintage: string | null; status: string | null }[];
}

export interface StepProps {
  data: SetupData;
  go: (k: SetupStepKey) => void;
}

