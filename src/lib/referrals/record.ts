import "server-only";
import { describeError } from "@/lib/errors";
import { logEvent } from "@/lib/events";
import { AUTH_LIMITS, buckets, takeLimit } from "@/lib/limits/rate";
import { svc } from "@/lib/supabase/service";

/**
 * Referral bookkeeping: counting visits to a referral link, remembering who referred a new
 * account, and marking the referral as verified once that account has confirmed its email.
 * Nothing here may ever block or fail the request it runs in, so no function throws.
 */

/** Cookie that carries the referral code from the first visit to the sign-up form. */
export const REFERRAL_COOKIE = "li_ref";
export const REFERRAL_COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 30;

/** Same alphabet as intel.new_referral_code(): 8 characters, no look-alikes. */
const REFERRAL_CODE = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/;

/** A well-formed referral code in its stored spelling, or null. Does not check that it exists. */
export function normalizeReferralCode(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const code = raw.trim().toUpperCase();
  return REFERRAL_CODE.test(code) ? code : null;
}

async function referrerOf(code: string): Promise<string | null> {
  const { data, error } = await svc().from("profiles").select("user_id").eq("referral_code", code).maybeSingle();
  if (error || !data) return null;
  return data.user_id;
}

/**
 * Count one visit to a referral link (intel.referral_visits, one row per code and UTC day).
 * At most a few per visitor address per hour are counted; unknown codes are ignored.
 */
export async function recordReferralVisit(code: string, ip: string): Promise<void> {
  try {
    const normalized = normalizeReferralCode(code);
    if (!normalized) return;
    const limit = await takeLimit(buckets.referralVisitIp(ip), AUTH_LIMITS.referralVisitPerIp);
    if (!limit.allowed) return;
    if (!(await referrerOf(normalized))) return;

    const db = svc();
    const day = new Date().toISOString().slice(0, 10);
    const inserted = await db.from("referral_visits").insert({ code: normalized, day, visits: 1 });
    if (!inserted.error || inserted.error.code !== "23505") return;

    // Today's row exists: add one, without losing a visit that is counted at the same moment.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const current = await db.from("referral_visits").select("visits").eq("code", normalized).eq("day", day).maybeSingle();
      if (current.error || !current.data) return;
      const updated = await db
        .from("referral_visits")
        .update({ visits: current.data.visits + 1 })
        .eq("code", normalized)
        .eq("day", day)
        .eq("visits", current.data.visits)
        .select("visits");
      if (updated.error || (updated.data ?? []).length > 0) return;
    }
  } catch {
    // Counting is best effort.
  }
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
