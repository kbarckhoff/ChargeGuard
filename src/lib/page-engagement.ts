import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { resolveActiveOrg } from "@/lib/active-org";
import { resolveActiveEngagement } from "@/lib/active-engagement";
import type { EngagementCtx } from "@/lib/engagement-data";

// Server-page bootstrap for the client workspace tabs: the signed-in user, the
// active client and the selected engagement (?auditId=, else the newest).
export async function pageEngagement(wantedId?: string | null): Promise<{
  admin: any; userId: string; orgId: string | null; isOwner: boolean; ctx: EngagementCtx | null; orgName: string;
}> {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  const admin = createAdminClient();
  const { orgId, isPlatformOwner } = await resolveActiveOrg(admin, user!.id);
  const { data: org } = orgId ? await admin.from("organizations").select("name, settings").eq("id", orgId).maybeSingle() : { data: null };
  const picked = await resolveActiveEngagement(admin, orgId, wantedId);
  let ctx: EngagementCtx | null = null;
  if (picked && orgId) {
    const { data: audit } = await admin.from("audits").select("*").eq("id", picked.id).maybeSingle();
    if (audit) ctx = { userId: user!.id, orgId, isOwner: isPlatformOwner, audit, locked: audit.status === "completed", settings: ((org as any)?.settings || {}) as Record<string, any> };
  }
  return { admin, userId: user!.id, orgId, isOwner: isPlatformOwner, ctx, orgName: (org as any)?.name || "" };
}
