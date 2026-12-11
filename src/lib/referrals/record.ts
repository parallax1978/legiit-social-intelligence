import "server-only";
import { describeError } from "@/lib/errors";
import { logEvent } from "@/lib/events";
import { normalizeReferralCode } from "@/lib/auth/proxy-helpers";
import { svc } from "@/lib/supabase/service";

/**
 * Referral bookkeeping: counting visits to a referral link, remembering who referred a new
 * account, and marking the referral as verified once that account has confirmed its email.
 * Nothing here may ever block or fail the request it runs in, so no function throws.
 *
 * The cookie name, the code format and the visit counter live in `@/lib/auth/proxy-helpers`
 * (the proxy uses them and must not import this server-only module); they are re-exported here.
 */

export { REFERRAL_COOKIE, REFERRAL_COOKIE_MAX_AGE_SECONDS, normalizeReferralCode, recordReferralVisit } from "@/lib/auth/proxy-helpers";

/** The account behind a referral code. Closed accounts refer nobody. */
async function referrerOf(code: string): Promise<string | null> {
  const { data, error } = await svc().from("profiles").select("*").eq("referral_code", code).maybeSingle();
  if (error || !data) return null;
  // closed_at comes from migration 0010, newer than the generated database types.
  const closedAt: unknown = (data as Record<string, unknown>).closed_at;
  return closedAt ? null : data.user_id;
}

/**
 * Remember that a new account came through a referral link. Returns true when the referral was
 * recorded. Ignores unknown codes, a customer's own code, and accounts that already have a referrer.
 */
export async function attachReferral(newUserId: string, code: string | null | undefined): Promise<boolean> {
  try {
    const normalized = normalizeReferralCode(code);
    if (!normalized) return false;
    const referrerId = await referrerOf(normalized);
    if (!referrerId || referrerId === newUserId) return false;

    const db = svc();
    const inserted = await db
      .from("referrals")
      .upsert({ referrer_user_id: referrerId, referred_user_id: newUserId, code: normalized }, { onConflict: "referred_user_id", ignoreDuplicates: true })
      .select("id");
    if (inserted.error) {
      await logEvent("warn", "referrals", "Could not record a referral", { error: inserted.error.message }, "referral_attach_failed");
      return false;
    }
    if ((inserted.data ?? []).length === 0) return false;
    await db.from("profiles").update({ referred_by: referrerId }).eq("user_id", newUserId).is("referred_by", null);
    return true;
  } catch (err) {
    await logEvent("warn", "referrals", "Could not record a referral", { error: describeError(err) }, "referral_attach_failed");
    return false;
  }
}

/**
 * An account that has not confirmed its email yet was signed up again: forget who was recorded as
 * its referrer, so that the attempt its owner actually confirms decides. A referral that already
 * counts (verified or active) is never touched.
 */
export async function resetUnverifiedReferral(userId: string): Promise<void> {
  try {
    const db = svc();
    const removed = await db.from("referrals").delete().eq("referred_user_id", userId).eq("status", "signed_up").select("referrer_user_id");
    if (removed.error) {
      await logEvent("warn", "referrals", "Could not reset an unconfirmed referral", { error: removed.error.message }, "referral_reset_failed");
      return;
    }
    for (const row of removed.data ?? []) {
      await db.from("profiles").update({ referred_by: null }).eq("user_id", userId).eq("referred_by", row.referrer_user_id);
    }
  } catch (err) {
    await logEvent("warn", "referrals", "Could not reset an unconfirmed referral", { error: describeError(err) }, "referral_reset_failed");
  }
}

/** The referred account has confirmed its email: the referral now counts for the referrer. */
export async function markReferralVerified(userId: string): Promise<void> {
  try {
    const { error } = await svc()
      .from("referrals")
      .update({ status: "verified", verified_at: new Date().toISOString() })
      .eq("referred_user_id", userId)
      .eq("status", "signed_up");
    if (error) await logEvent("warn", "referrals", "Could not mark a referral as verified", { error: error.message }, "referral_verify_failed");
  } catch (err) {
    await logEvent("warn", "referrals", "Could not mark a referral as verified", { error: describeError(err) }, "referral_verify_failed");
  }
}
