import "server-only";
import { z } from "zod";
import type { Actor } from "@/lib/auth/actor";
import { env } from "@/lib/env";
import { REFERRAL_BONUS_CAP } from "@/lib/limits";
import { ResearchError } from "@/lib/research/errors";
import { getPolicy } from "@/lib/settings/store";
import { svc, unwrap, unwrapRows } from "@/lib/supabase/service";

/**
 * What a customer can see about their own invite link: the link, how many people visited it,
 * signed up through it and confirmed their email, and the research bonus that earns. Counts only:
 * nothing here ever names, identifies or contacts the people who were referred.
 *
 * How the rows are written (src/lib/referrals/record.ts, src/lib/auth/proxy-helpers.ts):
 * - visits: one intel.referral_visits row per code and UTC day, limited per visitor network;
 * - sign-ups: one intel.referrals row per referred account (the account id is unique, so nobody is
 *   counted twice, and a customer's own code is refused, so there is no self-referral);
 * - status "signed_up" → "verified" once the referred account confirms its email ("active" is a
 *   later state that still counts as verified).
 * The bonus is counted exactly as the daily allowance applies it (src/lib/limits/usage.ts).
 */

export const REFERRAL_STATUSES = ["signed_up", "verified", "active"] as const;
export type ReferralStatus = (typeof REFERRAL_STATUSES)[number];

/** Plain labels for the customer's list. */
export const REFERRAL_STATUS_LABEL: Record<ReferralStatus, string> = {
  signed_up: "Signed up, email not confirmed yet",
  verified: "Confirmed",
  active: "Confirmed",
};

export type ReferralStats = {
  code: string;
  /** The invite link to share: the home page with `?ref=<code>`. */
  link: string;
  /** Visits to the link that were counted (a few per visitor network per hour at most). */
  visits: number;
  /** Accounts created through the link. */
  signups: number;
  /** Of those, accounts whose email address is confirmed: these earn the bonus. */
  verified: number;
  /** Extra research runs per day earned now. */
  bonusResearchPerDay: number;
  /** Extra research runs per day each confirmed referral earns (operator setting). */
  bonusPerReferral: number;
  /** At most this many confirmed referrals count towards the bonus. */
  cap: number;
};

export type ReferralItem = {
  /** The day the referred account was created (YYYY-MM-DD, UTC). */
  joinedAt: string;
  status: ReferralStatus;
};

export type ReferralList = { items: ReferralItem[]; nextCursor: string | null };

const COUNTED_STATUSES: ReferralStatus[] = ["verified", "active"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}(?::?\d{2})?)$/;
const VISIT_PAGE = 1000;
/** Days of visit rows read at most (about 27 years of daily rows). */
const MAX_VISIT_ROWS = 10_000;

function noProfile(): ResearchError {
  return new ResearchError("not_found", "Your invite link isn't ready yet. Please reload the page in a moment.");
}

/** The customer's own referral code, read through their own client. */
async function ownCode(actor: Actor): Promise<string> {
  const row = unwrap(await actor.db.from("profiles").select("referral_code").eq("user_id", actor.userId).maybeSingle(), "load referral code");
  if (!row || !row.referral_code) throw noProfile();
  return row.referral_code;
}

/** The invite link for a code. */
export function referralLink(code: string): string {
  return `${env.siteUrl()}/?ref=${encodeURIComponent(code)}`;
}

/** Bonus research runs per day for a number of confirmed referrals, as the daily allowance applies it. */
export function referralBonus(verified: number, bonusPerReferral: number): number {
  const counted = Math.min(Math.max(Math.floor(verified), 0), REFERRAL_BONUS_CAP);
  return Math.max(bonusPerReferral, 0) * counted;
}

async function countReferrals(actor: Actor, statuses?: readonly ReferralStatus[]): Promise<number> {
  let query = actor.db.from("referrals").select("id", { count: "exact", head: true }).eq("referrer_user_id", actor.userId);
  if (statuses) query = query.in("status", [...statuses]);
  const result = await query;
  unwrap(result, "count referrals");
  return result.count ?? 0;
}

/**
 * Counted visits to the code's link. intel.referral_visits has no customer-readable policy, so it
 * is read with the service client, filtered by the customer's OWN code (read through their own
 * client just before).
 */
async function countVisits(code: string): Promise<number> {
  let total = 0;
  for (let from = 0; from < MAX_VISIT_ROWS; from += VISIT_PAGE) {
    const rows = unwrapRows(
      await svc().from("referral_visits").select("day, visits").eq("code", code).order("day", { ascending: true }).range(from, from + VISIT_PAGE - 1),
      "count referral visits",
    );
    for (const row of rows) total += Math.max(row.visits, 0);
    if (rows.length < VISIT_PAGE) break;
  }
  return total;
}

/** The customer's invite link and what it has earned. Counts only, from their own code. */
export async function getReferralStats(actor: Actor): Promise<ReferralStats> {
  const code = await ownCode(actor);
  const [visits, signups, verified, policy] = await Promise.all([countVisits(code), countReferrals(actor), countReferrals(actor, COUNTED_STATUSES), getPolicy()]);
  const bonusPerReferral = policy.usage.referralBonusResearch;
  return {
    code,
    link: referralLink(code),
    visits,
    signups,
    verified,
    bonusResearchPerDay: referralBonus(verified, bonusPerReferral),
    bonusPerReferral,
    cap: REFERRAL_BONUS_CAP,
  };
}

const CursorSchema = z.object({ c: z.string().regex(TIMESTAMP), i: z.string().regex(UUID) });

function encodeCursor(createdAt: string, id: string): string {
  return Buffer.from(JSON.stringify({ c: createdAt, i: id }), "utf8").toString("base64url");
}

function decodeCursor(cursor: string | null | undefined): { c: string; i: string } | null {
  if (typeof cursor !== "string" || cursor === "" || cursor.length > 300) return null;
  try {
    const parsed = CursorSchema.safeParse(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function toStatus(value: string): ReferralStatus {
  return value === "verified" || value === "active" ? value : "signed_up";
}

/** The UTC calendar day of a timestamp, or the first ten characters when it cannot be read. */
function dayOf(timestamp: string): string {
  const ms = Date.parse(timestamp);
  return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : timestamp.slice(0, 10);
}

/**
 * The people who joined through the customer's link, newest first: only the day they joined and
 * whether their email is confirmed. Never an email address, a name or an account id.
 */
export async function listReferrals(actor: Actor, opts: { limit?: number; cursor?: string | null } = {}): Promise<ReferralList> {
  const asked = typeof opts.limit === "number" && Number.isFinite(opts.limit) ? Math.floor(opts.limit) : 50;
  const limit = Math.min(Math.max(asked, 1), 100);
  const after = decodeCursor(opts.cursor);
  // Only columns a customer's own client may read (the referred account's id is not one of them).
  let query = actor.db.from("referrals").select("id, status, created_at").eq("referrer_user_id", actor.userId);
  // The cursor was validated above (timestamp and uuid shapes); the time is quoted for the filter syntax.
  if (after) query = query.or(`created_at.lt."${after.c}",and(created_at.eq."${after.c}",id.lt.${after.i})`);
  const rows = unwrapRows(
    await query.order("created_at", { ascending: false }).order("id", { ascending: false }).limit(limit + 1),
    "list referrals",
  );
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    items: page.map((row) => ({ joinedAt: dayOf(row.created_at), status: toStatus(row.status) })),
    nextCursor: rows.length > limit && last ? encodeCursor(last.created_at, last.id) : null,
  };
}
