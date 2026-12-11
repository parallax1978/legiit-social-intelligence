import "server-only";
import { env } from "@/lib/env";
import { describeError } from "@/lib/errors";
import { audit } from "@/lib/events";
import { svc } from "@/lib/supabase/service";
import { findAccountByEmail } from "./accounts";

/**
 * Operator (admin) role and account lookups through the Supabase Auth admin API.
 *
 * Operator access needs BOTH (finding 2 of docs/build/reports/accounts-security-review.md):
 * - a row in intel.user_roles, which only the service role can write, granted explicitly with
 *   `scripts/admin/grant-operator.ts` (audited); nothing grants it automatically; and
 * - the account's confirmed address still listed in ADMIN_EMAILS when the check runs, so removing
 *   an address from the list withdraws access at once.
 * Checking never writes anything, so it is safe during a page render.
 */

/** Is this address on the operator list (ADMIN_EMAILS)? Says nothing about who controls it. */
export function isListedAdminEmail(email: string | null | undefined): boolean {
  if (!email) return false;
  return env.adminEmails().includes(email.trim().toLowerCase());
}

/** Both conditions, given the role row and the account as the auth server describes it. */
export function operatorAccess(input: { hasRoleRow: boolean; email: string | null; emailVerified: boolean }): boolean {
  return input.hasRoleRow && input.emailVerified && isListedAdminEmail(input.email);
}

async function hasRoleRow(userId: string): Promise<boolean> {
  const { data, error } = await svc().from("user_roles").select("role").eq("user_id", userId).eq("role", "admin").maybeSingle();
  if (error) throw new Error(`could not read the role of an account: ${error.message}`);
  return data !== null;
}

/**
 * Is this account an operator right now? Pass `account` when its address and confirmation are
 * already known from the auth server; otherwise they are looked up. Answers "no" when anything
 * cannot be read.
 */
export async function isAdmin(userId: string, account?: { email: string | null; emailVerified: boolean }): Promise<boolean> {
  try {
    if (!(await hasRoleRow(userId))) return false;
    const known = account ?? (await getAccount(userId));
    if (!known) return false;
    return operatorAccess({ hasRoleRow: true, email: known.email, emailVerified: known.emailVerified });
  } catch (err) {
    console.error("[auth] could not check the operator role of an account", describeError(err));
    return false;
  }
}

export type OperatorChange = "granted" | "revoked" | "no_such_account";

/**
 * Grant or withdraw the operator role of the account registered with `email`. Service role only;
 * for `scripts/admin/grant-operator.ts`. Audited without the address. The role only takes effect
 * while the address is also listed in ADMIN_EMAILS and confirmed.
 */
export async function setOperatorRole(email: string, change: "grant" | "revoke", changedBy: string | null = null): Promise<OperatorChange> {
  const account = await findAccountByEmail(email.trim().toLowerCase());
  if (!account) return "no_such_account";
  const db = svc();
  if (change === "grant") {
    const { error } = await db.from("user_roles").upsert({ user_id: account.userId, role: "admin", granted_by: changedBy }, { onConflict: "user_id" });
    if (error) throw new Error(`could not grant the operator role: ${error.message}`);
    await audit(changedBy, "admin.grant", account.userId, { via: "grant_operator_script", listed: isListedAdminEmail(email) });
    return "granted";
  }
  const { error } = await db.from("user_roles").delete().eq("user_id", account.userId);
  if (error) throw new Error(`could not withdraw the operator role: ${error.message}`);
  await audit(changedBy, "admin.revoke", account.userId, { via: "grant_operator_script" });
  return "revoked";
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

export type AccountLookupResult = { status: "found"; account: AccountInfo } | { status: "missing" } | { status: "error" };

/**
 * The account behind a customer id, straight from the auth server, telling "no such account"
 * apart from "the auth server could not answer" (which must never be treated as "no account").
 */
export async function lookupAccount(userId: string): Promise<AccountLookupResult> {
  try {
    const { data, error } = await svc().auth.admin.getUserById(userId);
    if (error) {
      const status = error.status ?? 0;
      return status === 404 || error.code === "user_not_found" ? { status: "missing" } : { status: "error" };
    }
    const user = data.user;
    if (!user) return { status: "missing" };
    const bannedUntil = user.banned_until ? Date.parse(user.banned_until) : Number.NaN;
    return {
      status: "found",
      account: {
        userId: user.id,
        email: user.email ?? null,
        emailVerified: Boolean(user.email_confirmed_at),
        createdAt: user.created_at,
        disabled: Boolean(user.deleted_at) || (Number.isFinite(bannedUntil) && bannedUntil > Date.now()),
      },
    };
  } catch {
    return { status: "error" };
  }
}

/**
 * The account behind a customer id, straight from the auth server. For server-side work that has
 * a customer id but no session (sending a notification, a background job). Null when it does not
 * exist or cannot be read right now.
 */
export async function getAccount(userId: string): Promise<AccountInfo | null> {
  const result = await lookupAccount(userId);
  return result.status === "found" ? result.account : null;
}
