import "server-only";
import type { Actor } from "@/lib/auth/actor";
import { getPolicy } from "@/lib/settings/store";
import type { Policy } from "@/lib/settings/policy";
import { svc, unwrap } from "@/lib/supabase/service";
import { buckets, peekLimit, takeLimit } from "./rate";

/**
 * Daily allowances per customer. The day is the UTC day; counters live in intel.rate_limits.
 * Operators (admins) have no daily limit.
 */

export const ALLOWANCE_KINDS = ["research", "deepResearch", "followUps", "grades", "drafts", "apiResearch"] as const;
export type AllowanceKind = (typeof ALLOWANCE_KINDS)[number];

export type Allowance = {
  kind: AllowanceKind;
  allowed: boolean;
  /** Units per day, including any referral bonus. `null` means no daily limit. */
  limit: number | null;
  used: number;
  remaining: number | null;
  /** Midnight UTC, when the counter starts again. */
  resetAt: Date;
  /** What to tell the customer when `allowed` is false. */
  message: string | null;
};

const DAY_SECONDS = 86_400;
/** At most this many referred customers count towards the bonus. */
export const REFERRAL_BONUS_CAP = 10;

const LABELS: Record<AllowanceKind, { one: string; many: string }> = {
  research: { one: "research run", many: "research runs" },
  deepResearch: { one: "deep research run", many: "deep research runs" },
  followUps: { one: "follow-up question", many: "follow-up questions" },
  grades: { one: "creator report", many: "creator reports" },
  drafts: { one: "draft", many: "drafts" },
  apiResearch: { one: "API research run", many: "API research runs" },
};

function baseLimit(policy: Policy, kind: AllowanceKind): number {
  switch (kind) {
    case "research":
      return policy.usage.researchPerDay;
    case "deepResearch":
      return policy.usage.deepResearchPerDay;
    case "followUps":
      return policy.usage.followUpsPerDay;
    case "grades":
      return policy.usage.gradesPerDay;
    case "drafts":
      return policy.usage.draftsPerDay;
    case "apiResearch":
      return policy.usage.apiResearchPerDay;
  }
}

/** The sentence shown when today's allowance is used up (or the feature is switched off). */
export function allowanceMessage(kind: AllowanceKind, limit: number): string {
  const label = LABELS[kind];
  if (limit <= 0) {
    const many = label.many;
    return `${many.charAt(0).toUpperCase()}${many.slice(1)} are not available right now. Please check back later.`;
  }
  if (limit === 1) return `You have used today's 1 ${label.one}. It resets at midnight UTC.`;
  return `You have used today's ${limit} ${label.many}. They reset at midnight UTC.`;
}

function nextUtcMidnight(): Date {
  const dayMs = DAY_SECONDS * 1000;
  return new Date((Math.floor(Date.now() / dayMs) + 1) * dayMs);
}

async function verifiedReferralCount(userId: string): Promise<number> {
  const result = await svc()
    .from("referrals")
    .select("id", { count: "exact", head: true })
    .eq("referrer_user_id", userId)
    .in("status", ["verified", "active"]);
  unwrap(result, "count referrals");
  return result.count ?? 0;
}

/** Today's limit for this customer: the operator's number, plus the referral bonus for research. */
export async function dailyLimit(actor: Actor, kind: AllowanceKind): Promise<number | null> {
  if (actor.isAdmin) return null;
  const policy = await getPolicy();
  let limit = baseLimit(policy, kind);
  if (kind === "research" && policy.usage.referralBonusResearch > 0) {
    const referred = Math.min(await verifiedReferralCount(actor.userId), REFERRAL_BONUS_CAP);
    limit += policy.usage.referralBonusResearch * referred;
  }
  return limit;
}

function unlimited(kind: AllowanceKind): Allowance {
  return { kind, allowed: true, limit: null, used: 0, remaining: null, resetAt: nextUtcMidnight(), message: null };
}

/** What the customer has left today. Consumes nothing. */
export async function checkAllowance(actor: Actor, kind: AllowanceKind): Promise<Allowance> {
  const limit = await dailyLimit(actor, kind);
  if (limit === null) return unlimited(kind);
  const state = await peekLimit(buckets.usage(kind, actor.userId), { limit, windowSeconds: DAY_SECONDS });
  // An operator's grant is stored as negative use: never show it as "-2 used".
  const used = Math.max(state.used, 0);
  const allowed = limit > 0 && used < limit;
  return {
    kind,
    allowed,
    limit,
    used,
    remaining: Math.max(limit - state.used, 0),
    resetAt: state.resetAt,
    message: allowed ? null : allowanceMessage(kind, limit),
  };
}

/**
 * Use one unit of today's allowance. Atomic: two requests racing for the last unit cannot both win.
 * Call it at the moment the work is accepted; when the work then cannot start, give the unit back
 * with `refundAllowance`.
 */
export async function consumeAllowance(actor: Actor, kind: AllowanceKind): Promise<Allowance> {
  const limit = await dailyLimit(actor, kind);
  if (limit === null) return unlimited(kind);
  if (limit <= 0) {
    return { kind, allowed: false, limit, used: 0, remaining: 0, resetAt: nextUtcMidnight(), message: allowanceMessage(kind, limit) };
  }
  const taken = await takeLimit(buckets.usage(kind, actor.userId), { limit, windowSeconds: DAY_SECONDS });
  return {
    kind,
    allowed: taken.allowed,
    limit,
    used: Math.max(taken.used, 0),
    remaining: taken.remaining,
    resetAt: taken.resetAt,
    message: taken.allowed ? null : allowanceMessage(kind, limit),
  };
}

/** Give back one unit taken with `consumeAllowance` (the work was refused or could not start). */
export async function refundAllowance(actor: Actor, kind: AllowanceKind): Promise<void> {
  if (actor.isAdmin) return;
  const bucket = buckets.usage(kind, actor.userId);
  const state = await peekLimit(bucket, { limit: 1, windowSeconds: DAY_SECONDS });
  if (state.used <= 0) return;
  await takeLimit(bucket, { limit: state.used, windowSeconds: DAY_SECONDS, cost: -1 });
}

/** Every allowance at once, for a "what you have left today" view. Consumes nothing. */
export async function listAllowances(actor: Actor): Promise<Allowance[]> {
  return Promise.all(ALLOWANCE_KINDS.map((kind) => checkAllowance(actor, kind)));
}
