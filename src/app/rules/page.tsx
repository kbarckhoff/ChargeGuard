import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { RulesView, type RuleSourceRow } from "@/components/engagement/RulesView";

// Rule library: Greg's Rule-to-Source Map (global rule_sources). /rules?rule=
export default async function RulesPage({ searchParams }: { searchParams: Promise<{ rule?: string }> }) {
  const { rule } = await searchParams;
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  const admin = createAdminClient();
  const { data: me } = await admin.from("users").select("is_platform_owner").eq("id", user!.id).maybeSingle();
  const { data, error } = await admin.from("rule_sources").select("*").limit(5000);
  const key = (id: string) => {
    const m = /^#(\d+)/.exec(id);
    return m ? `0${m[1].padStart(4, "0")}${id}` : `1${id.replace(/\d+/g, (d) => d.padStart(4, "0"))}`;
  };
  const rows = ((data || []) as RuleSourceRow[]).sort((a, b) => key(a.rule_id).localeCompare(key(b.rule_id)));
  return <RulesView rows={rows} migrationMissing={!!error} isOwner={!!me?.is_platform_owner} initialRule={rule || null} />;
}
