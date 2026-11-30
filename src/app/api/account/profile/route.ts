import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { fail, sessionUser } from "@/lib/route-helpers";

export const runtime = "nodejs";

// POST /api/account/profile { full_name, title }
// Your own profile. Name lives on users.full_name; title has no column, so it
// is kept in the auth user's metadata. Email is read-only (it is the sign-in).
export async function POST(request: Request) {
  const user = await sessionUser();
  if (!user) return fail("Not authenticated", 401);
  const b = await request.json().catch(() => ({}));
  const name = String(b?.full_name ?? "").trim().slice(0, 120);
  const title = String(b?.title ?? "").trim().slice(0, 120);
  if (!name) return fail("Enter your name.");
  const admin = createAdminClient();
  const { error } = await admin.from("users").update({ full_name: name }).eq("id", user.id);
  if (error) return fail(error.message, 500);
  const { error: e2 } = await admin.auth.admin.updateUserById(user.id, { user_metadata: { ...(user.user_metadata || {}), full_name: name, title } });
  if (e2) return fail(e2.message, 500);
  return NextResponse.json({ ok: true });
}
