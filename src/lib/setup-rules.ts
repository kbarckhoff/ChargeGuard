// ─── Setup rule state ───────────────────────────────────────
// Joins the engine's rule catalog, Greg's setup rule groups, the engagement tier,
// facility type, rule toggles, setup answers and the Rule-to-Source map into one
// view used by Setup > Engagement and Setup > Run Analysis. Pure, no I/O.

import { RULE_CATALOG, ruleIdsForFacility, type FacilityType, type RuleItem } from "./rule-catalog";
import { SETUP_RULE_GROUPS, groupRunsInTier, gregRefFor, engineRuleRunsInTier, type SetupRuleGroup, type Tier } from "./greg-model";
import { blockedRulesFor, blockedEngineIds, type BlockedRule, type SetupFacts } from "./setup-questions";

export interface RuleSourceRow { rule_id: string; status: string }

export interface RuleState extends RuleItem {
  group: string;          // SetupRuleGroup.key
  applies: boolean;       // facility type
  inTier: boolean;
  enabled: boolean;       // not turned off on this engagement
  blocked: boolean;       // every engine id is held back by a setup answer
  validated: boolean | null; // null = the Rule-to-Source map is empty, so not applied
}

export interface GroupState extends SetupRuleGroup {
  rules: RuleState[];
  inTier: boolean;
}

const ITEM_GROUP: Record<string, string> = {};
for (const g of SETUP_RULE_GROUPS) for (const k of g.items) ITEM_GROUP[k] = g.key;

/** Status lookup over the Rule-to-Source map by engine id or Greg ref. */
export function validationLookup(rows: RuleSourceRow[] | null): ((engineId: string) => boolean) | null {
  if (!rows || !rows.length) return null;
  const byId = new Map(rows.map((r) => [String(r.rule_id), String(r.status)]));
  return (id: string) => {
    if (byId.get(id) === "validated") return true;
    const ref = gregRefFor(id, null);
    return !!ref && byId.get(ref) === "validated";
  };
}

export function setupRuleView(args: {
  tier: Tier;
  facilityType: FacilityType;
  disabled: Iterable<string>;
  facts: SetupFacts | null | undefined;
  ruleSources: RuleSourceRow[] | null;
}): { groups: GroupState[]; rules: RuleState[]; blocked: BlockedRule[] } {
  const disabled = new Set(args.disabled);
  const facIds = ruleIdsForFacility(args.facilityType);
  const catalogIds = new Set<string>();
  for (const g of RULE_CATALOG) for (const i of g.items) i.ids.forEach((id) => catalogIds.add(id));
  const isActive = (id: string) =>
    engineRuleRunsInTier(id, args.tier) && !disabled.has(id) && (!catalogIds.has(id) || facIds.has(id));
  const blocked = blockedRulesFor(args.facts, args.tier, isActive);
  const blockedIds = blockedEngineIds(blocked);
  const isValidated = validationLookup(args.ruleSources);

  const groupTier: Record<string, SetupRuleGroup["tier"]> = Object.fromEntries(SETUP_RULE_GROUPS.map((g) => [g.key, g.tier]));
  const rules: RuleState[] = [];
  for (const g of RULE_CATALOG) {
    for (const i of g.items) {
      const group = ITEM_GROUP[i.key] || "hygiene";
      rules.push({
        ...i,
        group,
        applies: i.ids.some((id) => facIds.has(id)),
        // Per rule, from the register tier of its checks (Rapid runs the R and R/F rules), not the group's label.
        inTier: i.ids.length ? i.ids.some((id) => engineRuleRunsInTier(id, args.tier)) : groupRunsInTier(groupTier[group] || "F", args.tier),
        enabled: !i.ids.some((id) => disabled.has(id)),
        blocked: i.ids.length > 0 && i.ids.every((id) => blockedIds.has(id)),
        validated: isValidated ? i.ids.some((id) => isValidated(id)) : null,
      });
    }
  }
  const groups: GroupState[] = SETUP_RULE_GROUPS.map((g) => ({
    ...g,
    inTier: groupRunsInTier(g.tier, args.tier) || rules.some((r) => r.group === g.key && r.applies && r.inTier),
    rules: rules.filter((r) => r.group === g.key && r.applies),
  }));
  return { groups, rules, blocked };
}

/** Does a rule actually run on the next scan? */
export const ruleWillRun = (r: RuleState) => r.applies && r.inTier && r.enabled && !r.blocked;
