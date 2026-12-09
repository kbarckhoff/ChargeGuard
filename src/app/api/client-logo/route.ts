import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { resolveActiveOrg } from "@/lib/active-org";
import { fail, sessionUser } from "@/lib/route-helpers";
import { clientSettingsGate } from "@/components/findings2/multi-analyst";
import { cleanLogo } from "@/lib/client-logo";

export const runtime = "nodejs";

// POST /api/client-logo { logo: dataURL | null } sets or removes the active client's
// logo (organizations.settings.logo). Same permission as Client settings.
export async function POST(request: Request) {
  const user = await sessionUser();
  if (!user) return fail("Not authenticated", 401);
  const admin = createAdminClient();
  const gate = await clientSettingsGate(admin, user.id);
  if (!gate.ok) return fail(gate.error, gate.status);
  const { orgId } = await resolveActiveOrg(admin, user.id);
  if (!orgId) return fail("No client selected", 404);
  const body = await request.json().catch(() => ({}));
  const logo = body?.logo == null ? null : cleanLogo(body.logo);
  if (body?.logo != null && !logo) return fail("Use a PNG or JPG logo under 400 KB.");
  const { data: org } = await admin.from("organizations").select("settings").eq("id", orgId).single();
  const settings = { ...((org?.settings || {}) as Record<string, unknown>) };
  if (logo) settings.logo = logo; else delete settings.logo;
  const { error } = await admin.from("organizations").update({ settings }).eq("id", orgId);
  if (error) return fail(error.message, 500);
  return NextResponse.json({ ok: true });
}
