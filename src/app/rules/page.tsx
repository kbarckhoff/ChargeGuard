import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { RulesView, type RuleSourceRow } from "@/components/engagement/RulesView";
import { resolveWorkspace } from "@/lib/workspace";
import { fillRuleMeta, readRuleSources } from "@/lib/rule-library";
import { recheckRuleValidations } from "@/lib/rule-revalidation";

export const dynamic = "force-dynamic";

// Rule library: the active workspace's Rule-to-Source Map (rule_sources). /rules?rule=
export default async function RulesPage({ searchParams }: { searchParams: Promise<{ rule?: string }> }) {
  const { rule } = await searchParams;
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  const admin = createAdminClient();
  const ws = await resolveWorkspace(admin, user!.id);
  // Re-open only the validated rules whose definition or relied-on reference structure changed.
  await recheckRuleValidations(admin, { workspaceId: ws.workspaceId }).catch(() => null);
  const { data, error } = await readRuleSources(admin, ws.workspaceId);
  // Sorted by register ID (the engine ref breaks ties).
  const key = (r: RuleSourceRow) => {
    const id = r.register_id || r.rule_id;
    const m = /^#(\d+)/.exec(id);
    return (m ? `0${m[1].padStart(4, "0")}${id}` : `1${id.replace(/\d+/g, (d) => d.padStart(4, "0"))}`) + "|" + r.rule_id;
  };
  // Name, report tab, tier and owner come from the rule register when a stored row leaves them empty.
  const rows = fillRuleMeta((data || []) as RuleSourceRow[], true).sort((a, b) => key(a).localeCompare(key(b)));
  const wsName = ws.workspaces.find((w) => w.id === ws.workspaceId)?.name || null;
  return <RulesView rows={rows} migrationMissing={!!error} isOwner={ws.isWsAdmin} initialRule={rule || null} workspaceName={ws.isPlatformOwner ? wsName : null} />;
}
