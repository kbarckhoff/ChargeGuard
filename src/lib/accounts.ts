import { sendEmail, sesConfigured, renderEmail } from "./email";
import { genTempPassword } from "./otp";

// Create a Converge login: the auth user with a temporary password (email
// pre-confirmed, forced change on first sign-in, OTP on every sign-in), the
// users profile row in a workspace, an optional client membership, and the
// sign-in email. Used by the Admin invite and by "New workspace".

export function nameFromEmail(email: string): string {
  const local = email.split("@")[0] || email;
  return local.split(/[._-]+/).filter(Boolean).map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join(" ") || email;
}

export interface NewAccount {
  email: string;
  fullName?: string | null;
  appRole: "super_user" | "analyst" | "member";
  /** Home client; null for a workspace Admin who has no clients yet. */
  orgId: string | null;
  workspaceId: string | null;
  department?: string | null;
  inviterName: string;
  /** What the email says they were added to (client or workspace name). */
  placeName: string | null;
  origin: string;
}

export async function createAccount(db: any, a: NewAccount): Promise<
  { ok: true; userId: string; emailed: boolean; tempPassword?: string } | { ok: false; error: string; status: number }
> {
  const email = a.email.trim().toLowerCase();
  const fullName = (a.fullName || "").toString().trim() || nameFromEmail(email);
  const tempPassword = genTempPassword();
  const { data: created, error: cErr } = await db.auth.admin.createUser({
    email, password: tempPassword, email_confirm: true,
    user_metadata: { full_name: fullName, must_change_password: true },
  });
  if (cErr || !created?.user) {
    const msg = cErr?.message || "Could not create the account";
    const already = /already|registered|exists/i.test(msg);
    return { ok: false, error: already ? "An account with that email already exists." : msg, status: already ? 409 : 500 };
  }
  const uid = created.user.id;
  const row: Record<string, unknown> = {
    id: uid, org_id: a.orgId, email, full_name: fullName, role: "auditor",
    app_role: a.appRole, department: a.department || null, is_active: true,
  };
  if (a.workspaceId) row.workspace_id = a.workspaceId;
  const { error: uErr } = await db.from("users").insert(row);
  if (uErr) {
    await db.auth.admin.deleteUser(uid).catch(() => {});
    return { ok: false, error: uErr.message, status: 500 };
  }
  if (a.orgId) await db.from("org_members").upsert({ user_id: uid, org_id: a.orgId }, { onConflict: "user_id,org_id" });

  const loginUrl = `${a.origin}/auth/login`;
  const place = a.placeName ? ` — ${a.placeName}` : "";
  const subject = `Your Converge account${place}`;
  const text =
    `${a.inviterName} added you to Converge.\n\n` +
    `Sign in here: ${loginUrl}\n` +
    `Email: ${email}\n` +
    `Temporary password: ${tempPassword}\n\n` +
    `On your first sign-in you'll set a new password and enter a one-time code we email you.`;
  const html = renderEmail({
    origin: a.origin,
    title: "Your Converge account is ready",
    paragraphs: [
      `${a.inviterName} set up a Converge account for you${a.placeName ? ` at ${a.placeName}` : ""}.`,
      `Sign in with your email (${email}) and the temporary password below.`,
    ],
    code: tempPassword,
    button: { text: "Sign in to Converge", url: loginUrl },
    footnote: "On your first sign-in you'll set a new password and enter a one-time code we email you.",
  });
  let emailed = false;
  try { emailed = (await sendEmail([email], subject, text, html)).ok; } catch { emailed = false; }
  // If email isn't configured or failed, hand the temp password back so the admin
  // can share it securely. Never return it when the email went out.
  return { ok: true, userId: uid, emailed, tempPassword: sesConfigured() && emailed ? undefined : tempPassword };
}
