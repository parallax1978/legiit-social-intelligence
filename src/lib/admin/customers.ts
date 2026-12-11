import "server-only";
import type { Actor } from "@/lib/auth/actor";
import { getAccount, operatorAccess } from "@/lib/auth/admin";
import { audit } from "@/lib/events";
import { ALLOWANCE_KINDS, buckets, takeLimit, type AllowanceKind } from "@/lib/limits";
import { svc, unwrap, unwrapRows } from "@/lib/supabase/service";
import { utcDayStart, utcMonthStart } from "./cost-math";
import { customerSpendThisMonth, readPages } from "./costs";
import { assertOperator } from "./guard";
import { isUuid } from "./queue";
import type { AllowanceUse, CustomerView, CustomersView } from "./types";

export const CUSTOMERS_PAGE_SIZE = 25;
/** Most extra units an operator can grant in one go. */
export const MAX_GRANT = 100;
const DAY_SECONDS = 86_400;
/** Rows read per list below (the page's accounts only); far above what 25 accounts produce. */
const ROWS_CAP = 100_000;

export const ALLOWANCE_LABELS: Record<AllowanceKind, string> = {
  research: "Research",
  deepResearch: "Deep research",
  followUps: "Follow-ups",
  grades: "Creator reports",
  drafts: "Drafts",
  apiResearch: "API research",
};

export function isAllowanceKind(value: unknown): value is AllowanceKind {
  return typeof value === "string" && (ALLOWANCE_KINDS as readonly string[]).includes(value);
}

/** Today's counters of these buckets, read in small batches to keep each request short. */
async function readUsage(bucketNames: readonly string[], dayStart: string): Promise<{ bucket: string; count: number }[]> {
  const out: { bucket: string; count: number }[] = [];
  for (let i = 0; i < bucketNames.length; i += 40) {
    const batch = bucketNames.slice(i, i + 40);
    out.push(...unwrapRows(await svc().from("rate_limits").select("bucket, count").in("bucket", batch).eq("window_start", dayStart), "read today's allowance use"));
  }
  return out;
}

/**
 * Customer accounts, newest first, with what they used this month and today. Shows account
 * facts only: never questions, reports, focus, business context or messages.
 */
export async function listCustomers(actor: Actor | null, now: Date, page: number): Promise<CustomersView> {
  assertOperator(actor);
  const safePage = Number.isInteger(page) && page >= 1 ? page : 1;
  const offset = (safePage - 1) * CUSTOMERS_PAGE_SIZE;

  const result = await svc()
    .from("profiles")
    .select("user_id, onboarding_status, last_seen_at, created_at", { count: "exact" })
    .order("created_at", { ascending: false })
    .order("user_id", { ascending: true })
    .range(offset, offset + CUSTOMERS_PAGE_SIZE - 1);
  const profiles = unwrapRows(result, "list customers");
  const total = result.count ?? 0;
  const ids = profiles.map((p) => p.user_id);
  if (ids.length === 0) return { generatedAt: now.toISOString(), page: safePage, pageSize: CUSTOMERS_PAGE_SIZE, total, customers: [] };

  const monthStart = utcMonthStart(now).toISOString();
  const dayStart = utcDayStart(now).toISOString();
  const usageBuckets = ids.flatMap((id) => ALLOWANCE_KINDS.map((kind) => buckets.usage(kind, id)));

  const [accounts, runs, spend, usage, referrals, roles] = await Promise.all([
    Promise.all(ids.map((id) => getAccount(id).catch(() => null))),
    // Read in pages: a single read stops silently at 1,000 rows.
    readPages<{ id: string; user_id: string | null }>(
      (a, b) => svc().from("research_runs").select("id, user_id").in("user_id", ids).neq("origin", "agent").gte("created_at", monthStart).order("id").range(a, b),
      ROWS_CAP,
      "count research runs this month",
    ).then((r) => r.rows),
    customerSpendThisMonth(now),
    readUsage(usageBuckets, dayStart),
    readPages<{ id: string; referrer_user_id: string; status: string }>(
      (a, b) => svc().from("referrals").select("id, referrer_user_id, status").in("referrer_user_id", ids).order("id").range(a, b),
      ROWS_CAP,
      "count referrals",
    ).then((r) => r.rows),
    svc()
      .from("user_roles")
      .select("user_id")
      .in("user_id", ids)
      .eq("role", "admin")
      .then((r) => unwrapRows(r, "load operator roles")),
  ]);

  const runCount = new Map<string, number>();
  for (const r of runs) if (r.user_id) runCount.set(r.user_id, (runCount.get(r.user_id) ?? 0) + 1);
  const usageByBucket = new Map(usage.map((u) => [u.bucket, u.count]));
  const referralCount = new Map<string, { total: number; verified: number }>();
  for (const r of referrals) {
    const c = referralCount.get(r.referrer_user_id) ?? { total: 0, verified: 0 };
    c.total += 1;
    if (r.status === "verified" || r.status === "active") c.verified += 1;
    referralCount.set(r.referrer_user_id, c);
  }
  const operators = new Set(roles.map((r) => r.user_id));

  const customers: CustomerView[] = profiles.map((p, i) => {
    const account = accounts[i];
    const allowancesToday: AllowanceUse[] = ALLOWANCE_KINDS.map((kind) => ({
      kind,
      label: ALLOWANCE_LABELS[kind],
      used: usageByBucket.get(buckets.usage(kind, p.user_id)) ?? 0,
    }));
    return {
      userId: p.user_id,
      email: account?.email ?? null,
      emailVerified: account ? account.emailVerified : null,
      accountCreatedAt: account?.createdAt ?? null,
      firstSeenAt: p.created_at,
      lastSeenAt: p.last_seen_at,
      onboarding: p.onboarding_status,
      runsThisMonth: runCount.get(p.user_id) ?? 0,
      costThisMonth: spend.get(p.user_id) ?? { measured: 0, estimated: 0 },
      allowancesToday,
      referrals: referralCount.get(p.user_id) ?? { total: 0, verified: 0 },
      // The same rule the sign-in check applies: an operator role row AND a listed, confirmed email.
      isOperator: operatorAccess({ hasRoleRow: operators.has(p.user_id), email: account?.email ?? null, emailVerified: account?.emailVerified ?? false }),
    };
  });

  return { generatedAt: now.toISOString(), page: safePage, pageSize: CUSTOMERS_PAGE_SIZE, total, customers };
}

/**
 * Operator action: give a customer extra units of one allowance for today (UTC). Works by
 * lowering today's counter, so the extra units disappear at midnight UTC with the counter.
 */
export async function grantAllowance(actor: Actor | null, input: { userId: string; kind: string; amount: number }, now: Date): Promise<{ ok: boolean; message: string }> {
  assertOperator(actor);
  if (!isUuid(input.userId)) return { ok: false, message: "That account does not exist." };
  if (!isAllowanceKind(input.kind)) return { ok: false, message: "Choose which allowance to extend." };
  if (!Number.isInteger(input.amount) || input.amount < 1 || input.amount > MAX_GRANT) return { ok: false, message: `Grant between 1 and ${MAX_GRANT} extra units.` };

  const profile = unwrapRows(await svc().from("profiles").select("user_id").eq("user_id", input.userId).limit(1), "find the account");
  if (profile.length === 0) return { ok: false, message: "That account does not exist." };

  const taken = await takeLimit(buckets.usage(input.kind, input.userId), { limit: 2_000_000_000, windowSeconds: DAY_SECONDS, cost: -input.amount });
  if (!taken.allowed) return { ok: false, message: "The allowance counter could not be changed. Try again." };
  await audit(actor.userId, "admin.allowance.grant", input.userId, { kind: input.kind, amount: input.amount, day: now.toISOString().slice(0, 10) });
  const label = ALLOWANCE_LABELS[input.kind].toLowerCase();
  return { ok: true, message: `Granted ${input.amount} extra ${label} for today (until midnight UTC).` };
}

/** Number of customer accounts (for the Overview). */
export async function customerCount(): Promise<number> {
  const result = await svc().from("profiles").select("user_id", { count: "exact", head: true });
  unwrap(result, "count customers");
  return result.count ?? 0;
}
