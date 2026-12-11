import "server-only";
import { z } from "zod";
import { callIntelFunction } from "@/lib/limits/rpc";

/**
 * What the accounts layer reads about an account in one call each, through the database functions
 * of supabase/migrations/0010_account_security.sql (service role only). None of them changes
 * anything except `closeProfile` and `reopenProfile`.
 */

/** Marks an account whose password nobody knows: its owner chooses one right after confirming. */
export const CHOOSE_PASSWORD_FLAG = "li_choose_password";
/** Marks an account created by this product's own sign-up (app_metadata, set at creation). */
export const ORIGIN_FLAG = "li_origin";
export const ORIGIN_VALUE = "intel";

export type AccountLookup = {
  userId: string;
  emailConfirmed: boolean;
  /** Banned or deleted in the auth project. */
  disabled: boolean;
  /** Has the choose-a-password mark. */
  choosePassword: boolean;
  /** Created by this product's sign-up (not by the previous application or the auth API directly). */
  createdHere: boolean;
  createdAt: string;
  hasProfile: boolean;
  /** Set when the account was closed here (see `closeProfile`). */
  closedAt: string | null;
};

const lookupRow = z.object({
  user_id: z.string(),
  email_confirmed: z.boolean(),
  disabled: z.boolean(),
  choose_password: z.boolean(),
  created_here: z.boolean(),
  created_at: z.string(),
  has_profile: z.boolean(),
  closed_at: z.string().nullable(),
});

/**
 * The account registered with this address, or null. Read-only: unlike asking the auth server for a
 * link, it never replaces a link already sent or touches a password (finding 11).
 */
export async function findAccountByEmail(email: string): Promise<AccountLookup | null> {
  const rows = z.array(lookupRow).parse(await callIntelFunction("account_by_email", { p_email: email }));
  const row = rows[0];
  if (!row) return null;
  return {
    userId: row.user_id,
    emailConfirmed: row.email_confirmed,
    disabled: row.disabled,
    choosePassword: row.choose_password,
    createdHere: row.created_here,
    createdAt: row.created_at,
    hasProfile: row.has_profile,
    closedAt: row.closed_at,
  };
}

export type AccountState = { isAdminRole: boolean; hasProfile: boolean; closedAt: string | null };

const stateRow = z.object({ is_admin_role: z.boolean(), has_profile: z.boolean(), closed_at: z.string().nullable() });

/** Operator role row, profile and closure of one account, in one round trip. */
export async function accountState(userId: string): Promise<AccountState> {
  const rows = z.array(stateRow).parse(await callIntelFunction("account_state", { p_user_id: userId }));
  const row = rows[0];
  if (!row) return { isAdminRole: false, hasProfile: false, closedAt: null };
  return { isAdminRole: row.is_admin_role, hasProfile: row.has_profile, closedAt: row.closed_at };
}

/**
 * Does the previous application hold anything for this account? True also when that cannot be
 * determined: the account is then treated as shared and never deleted outright.
 */
export async function hasLegacyFootprint(userId: string): Promise<boolean> {
  try {
    return z.boolean().parse(await callIntelFunction("legacy_footprint", { p_user_id: userId }));
  } catch {
    return true;
  }
}

/** Empty the profile and mark it closed: the account cannot use this product until it is reopened. */
export async function closeProfile(userId: string): Promise<void> {
  await callIntelFunction("close_profile", { p_user_id: userId });
}

/** Reopen a closed profile. Returns whether it was closed. */
export async function reopenProfile(userId: string): Promise<boolean> {
  return z.boolean().parse(await callIntelFunction("reopen_profile", { p_user_id: userId }));
}

/** Does this account's app_metadata carry the choose-a-password mark? */
export function mustChoosePassword(appMetadata: unknown): boolean {
  return typeof appMetadata === "object" && appMetadata !== null && (appMetadata as Record<string, unknown>)[CHOOSE_PASSWORD_FLAG] === true;
}

/** Was this account created by this product's own sign-up? */
export function createdByThisProduct(appMetadata: unknown): boolean {
  return typeof appMetadata === "object" && appMetadata !== null && (appMetadata as Record<string, unknown>)[ORIGIN_FLAG] === ORIGIN_VALUE;
}
