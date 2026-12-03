import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { AppSidebar } from "@/components/layout/AppSidebar";
import { resolveWorkspace } from "@/lib/workspace";
import { ClientShell } from "@/components/layout/ClientShell";

// Shared chrome for every authenticated app route: the sidebar plus a content
// column. Each route's layout.tsx wraps its children in AppFrame (global pages)
// or ClientFrame (pages inside a client workspace). The auth check that each
// layout used to do lives here.
export async function AppFrame({ children, ownerOnly = false, adminOnly = false }: { children: React.ReactNode; ownerOnly?: boolean; adminOnly?: boolean }) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect("/auth/login");

  if (ownerOnly) {
    const { data: me } = await createAdminClient().from("users").select("is_platform_owner").eq("id", user.id).single();
    if (!me?.is_platform_owner) redirect("/portfolio");
  }
  // adminOnly: platform owners and Admins of the active workspace.
  if (adminOnly && !(await resolveWorkspace(createAdminClient(), user.id)).isWsAdmin) redirect("/portfolio");

  return (
    <div className="flex h-screen bg-white overflow-hidden">
      <AppSidebar />
      <main className="flex-1 flex flex-col overflow-hidden min-h-0 min-w-0">{children}</main>
    </div>
  );
}

/** A page inside a client: sidebar, client top bar and tabs, then the page. */
export async function ClientFrame({ children }: { children: React.ReactNode }) {
  return (
    <AppFrame>
      <ClientShell>{children}</ClientShell>
    </AppFrame>
  );
}
