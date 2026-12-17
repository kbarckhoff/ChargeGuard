import { thresholdsFrom } from "@/lib/rule-thresholds";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { resolveActiveOrg } from "@/lib/active-org";
import { PageHead } from "@/components/layout/PageHead";
import { ClientSettingsView } from "@/components/engagement/ClientSettingsView";
import { DEFAULT_CONFIDENCE_WEIGHTS, realizationRatesFrom, normWeights } from "@/lib/greg-model";
import { getActor } from "@/lib/roles";
import { canEditClientSettings } from "@/components/findings2/multi-analyst";

// Client settings (per client, organizations.settings): department routing
// overrides, realization rates and confidence weights.
export default async function ClientSettingsPage() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  const admin = createAdminClient();
  const { orgId } = await resolveActiveOrg(admin, user!.id);
  const { data: org } = orgId ? await admin.from("organizations").select("name, settings").eq("id", orgId).maybeSingle() : { data: null };
  if (!org) {
    return (
      <div className="flex-1 overflow-y-auto bg-[#f4f6f9]">
        <PageHead title="Client settings" sub="No client selected" />
      </div>
    );
  }
  const s = ((org as any).settings || {}) as Record<string, any>;
  const canEdit = canEditClientSettings(await getActor(admin, user!.id));
  return (
    <ClientSettingsView
      clientName={(org as any).name}
      canEdit={canEdit}
      routing={(s.routing || {}) as Record<string, string>}
      rates={realizationRatesFrom(s.realization_rates)}
      logo={typeof s.logo === "string" ? s.logo : null}
      weights={{ ...DEFAULT_CONFIDENCE_WEIGHTS, ...(normWeights(s.confidence_weights) || {}) }}
      thresholds={thresholdsFrom(s.rule_thresholds)}
    />
  );
}
