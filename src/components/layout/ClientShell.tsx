import { Suspense } from "react";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { resolveActiveOrg } from "@/lib/active-org";
import { listEngagements } from "@/lib/active-engagement";
import { ClientTopBar, ClientTabBar, type ShellEngagement } from "@/components/layout/ClientShellBars";

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] || "") + (parts.length > 1 ? parts[parts.length - 1][0] : "")).toUpperCase() || "?";
}

// Client workspace shell (server): loads the active client and its engagements
// once per layout render, then hands them to small client components that read
// ?auditId= to show the selected engagement and keep it on every tab link.
export async function ClientShell({ children }: { children: React.ReactNode }) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  const db = createAdminClient();
  const { orgId } = await resolveActiveOrg(db, user!.id);

  const [{ data: org }, { data: me }, list] = await Promise.all([
    orgId ? db.from("organizations").select("id, name").eq("id", orgId).maybeSingle() : Promise.resolve({ data: null }),
    db.from("users").select("full_name, email").eq("id", user!.id).maybeSingle(),
    listEngagements(db, orgId),
  ]);

  const engagements: ShellEngagement[] = list.map((a) => ({
    id: a.id, status: a.status, tier: a.tier, label: a.engagement_label,
    start: a.data_period_start, end: a.data_period_end, created_at: a.created_at,
  }));
  const who = (me as any)?.full_name || (me as any)?.email || "";

  return (
    <>
      <Suspense fallback={<div className="h-14 border-b border-[#e5e9f0] bg-white shrink-0" />}>
        <ClientTopBar clientName={(org as any)?.name || "No client selected"} engagements={engagements} initials={initials(who)} userName={who} />
        <ClientTabBar engagements={engagements} />
      </Suspense>
      <div className="flex-1 flex flex-col min-h-0 overflow-hidden">{children}</div>
    </>
  );
}
