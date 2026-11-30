import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { PageHead } from "@/components/layout/PageHead";
import { AccountSettings } from "@/components/engagement/AccountSettings";

// Settings: your own account only (profile, password, sign-in code). Client
// settings (routing, realization rates) live inside each client; users and
// client access are on Admin.
export default async function SettingsPage() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  const { data: profile } = await createAdminClient().from("users").select("full_name, email").eq("id", user!.id).maybeSingle();
  // The emailed sign-in code is enforced once email (SES) is configured; see lib/supabase/middleware.ts.
  const otpOn = !!(process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY && process.env.SES_FROM);
  const meta = (user?.user_metadata || {}) as Record<string, any>;
  return (
    <div className="flex-1 overflow-y-auto bg-[#f4f6f9]">
      <PageHead title="Settings" sub="Your own account. Client settings (routing, realization rates) live inside each client under the gear menu." />
      <AccountSettings
        name={(profile as any)?.full_name || meta.full_name || ""}
        title={meta.title || ""}
        email={(profile as any)?.email || user?.email || ""}
        otpOn={otpOn}
        lastSignIn={user?.last_sign_in_at || null}
      />
    </div>
  );
}
