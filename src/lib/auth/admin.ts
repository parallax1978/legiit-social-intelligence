import "server-only";
import { env } from "@/lib/env";
import { describeError } from "@/lib/errors";
import { audit } from "@/lib/events";
import { svc } from "@/lib/supabase/service";

/**
 * Operator (admin) role and account lookups through the Supabase Auth admin API.
 * The role lives in intel.user_roles, which only the service role can read or write.
 */

/** Is this address on the operator list (ADMIN_EMAILS)? Says nothing about who controls it. */
export function isListedAdminEmail(email: string | null | undefined): boolean {
  if (!email) return false;
  return env.adminEmails().includes(email.trim().toLowerCase());
}

/** Does this account hold the admin role? Answers "no" when the role cannot be read. */
export async function isAdmin(userId: string): Promise<boolean> {
  try {
    const { data, error } = await svc().from("user_roles").select("role").eq("user_id", userId).eq("role", "admin").maybeSingle();
    if (error) {
      console.error(`[auth] could not read the role of an account: ${error.message}`);
      return false;
    }
    return data !== null;
  } catch (err) {
    console.error("[auth] could not read the role of an account", describeError(err));
    return false;
  }
}

/**
 * Give the admin role to an account whose CONFIRMED email address is on the operator list.
 * Idempotent; called on every sign-in. Returns whether the account is entitled to the role.
 * `emailVerified` must come from the auth server (`email_confirmed_at`), never from the token's
 * user-editable metadata.
 */
export async function grantAdminIfListed(account: { userId: string; email: string | null; emailVerified: boolean }): Promise<boolean> {
  if (!account.emailVerified || !isListedAdminEmail(account.email)) return false;
  try {
    const { data, error } = await svc()
      .from("user_roles")
      .upsert({ user_id: account.userId, role: "admin", granted_by: null }, { onConflict: "user_id", ignoreDuplicates: true })
      .select("user_id");
    if (error) {
      console.error(`[auth] could not grant the admin role: ${error.message}`);
      return false;
    }
    if ((data ?? []).length > 0) await audit(account.userId, "admin.grant", account.userId, { reason: "listed_email" });
    return true;
  } catch (err) {
    console.error("[auth] could not grant the admin role", describeError(err));
    return false;
  }
}

export type AccountInfo = {
  userId: string;
  email: string | null;
  emailVerified: boolean;
  /** When the account was created in Supabase Auth (possibly by the previous application). */
  createdAt: string;
  /** Banned or deleted accounts must not be served. */
  disabled: boolean;
};

/**
 * The account behind a customer id, straight from the auth server. For server-side work that has
 * a customer id but no session (API keys, sending a notification). Null when it does not exist.
 */
export async function getAccount(userId: string): Promise<AccountInfo | null> {
  const { data, error } = await svc().auth.admin.getUserById(userId);
  if (error || !data.user) return null;
  const user = data.user;
  const bannedUntil = user.banned_until ? Date.parse(user.banned_until) : Number.NaN;
  return {
    userId: user.id,
    email: user.email ?? null,
    emailVerified: Boolean(user.email_confirmed_at),
    createdAt: user.created_at,
    disabled: Boolean(user.deleted_at) || (Number.isFinite(bannedUntil) && bannedUntil > Date.now()),
  };
}
