import "server-only";
import { lookupAccount } from "@/lib/auth/admin";
import { listUserTopics, uniqueIds } from "@/lib/corpus";
import { listFindings } from "@/lib/feed/store";
import type { Finding } from "@/lib/feed/types";
import { enqueueMany, type EnqueueItem } from "@/lib/jobs/queue";
import { PRIORITY } from "@/lib/jobs/types";
import type { Json } from "@/lib/supabase/database.types";
import { svc, unwrap, unwrapRows } from "@/lib/supabase/service";
import { ALERT_MIN_SCORE, alertsSentToday, digestEmailKey } from "../notify";
import { casSetting } from "./explorer";
import type { AgentTickContext, AgentTickResult } from "./index";

/**
 * Digest Mailer (tick, unpaid): queues the opted-in daily/weekly digests in the configured hour,
 * and content alerts at any hour. The emails themselves are composed and checked again when they
 * are sent (`email.send` → notify.ts).
 */

const DAY_MS = 86_400_000;
const MAX_DIGESTS_PER_TICK = 2000;
const MAX_ALERT_CUSTOMERS_PER_TICK = 300;
const ACCOUNT_LOOKUPS_AT_ONCE = 8;
/** intel.settings row remembering the UTC day whose digests were queued: { date }. */
export const DIGEST_DAY_KEY = "digest_day";

/* ------------------------------------------------------------------------------------------------
 * Pure rules
 * ---------------------------------------------------------------------------------------------- */

/** True when `now` is in the digest hour, or (catching up) later on the same UTC day. Pure. */
export function inDigestWindow(now: Date, digestHourUtc: number, catchUp = false): boolean {
  const hour = now.getUTCHours();
  return hour === digestHourUtc || (catchUp && hour > digestHourUtc);
}

/**
 * Which digest is due for a customer at `now`, if any: only in the configured UTC hour (or later
 * that day when catching up on a digest hour no tick ran in); daily every day, weekly on Mondays;
 * never twice on the same UTC day. Pure.
 */
export function digestDue(input: {
  now: Date;
  digestHourUtc: number;
  preference: string;
  unsubscribedAll: boolean;
  lastDigestAt: Date | null;
  catchUp?: boolean;
}): "daily" | "weekly" | null {
  if (input.unsubscribedAll || !inDigestWindow(input.now, input.digestHourUtc, input.catchUp === true)) return null;
  const period = input.preference === "daily" ? "daily" : input.preference === "weekly" && input.now.getUTCDay() === 1 ? "weekly" : null;
  if (!period) return null;
  const dayStart = Date.parse(`${input.now.toISOString().slice(0, 10)}T00:00:00Z`);
  if (input.lastDigestAt && input.lastDigestAt.getTime() >= dayStart) return null;
  return period;
}

/** How many more content alerts a customer may get today. Pure. */
export function alertSlotsLeft(input: { alertsPerDay: number; sentToday: number; queuedToday: number }): number {
  return Math.max(0, Math.floor(input.alertsPerDay) - Math.max(0, input.sentToday) - Math.max(0, input.queuedToday));
}

/**
 * Findings worth an alert, strongest first: on the customer's topics (the caller's query), first
 * seen after their last alert (and within the last day), demonstrated, with a score of at least
 * 80, not dismissed, and not already alerted or queued. Pure.
 */
export function alertCandidates(
  findings: readonly Pick<Finding, "id" | "evidenceLevel" | "score" | "firstSeenAt">[],
  input: { since: Date; excluded: ReadonlySet<string>; minScore?: number },
): string[] {
  const min = input.minScore ?? ALERT_MIN_SCORE;
  return [...findings]
    .filter((f) => f.evidenceLevel === "demonstrated" && f.score >= min && Date.parse(f.firstSeenAt) > input.since.getTime() && !input.excluded.has(f.id))
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    .map((f) => f.id);
}

/** When alerts look back to for one customer: their last alert, but never more than a day. Pure. */
export function alertsSince(lastAlertAt: Date | null, now: Date): Date {
  const dayAgo = now.getTime() - DAY_MS;
  return new Date(Math.max(dayAgo, lastAlertAt?.getTime() ?? dayAgo));
}

/* ------------------------------------------------------------------------------------------------
 * The tick
 * ---------------------------------------------------------------------------------------------- */

/** Tests: restrict the tick to these customers, and keep the digest day under another settings key. */
export type DigestsScope = { userIds?: readonly string[]; dayKey?: string };

/**
 * Customers a digest may be queued for: active accounts with a confirmed address. An account the
 * auth server could not read right now is kept — the send checks it again, and is retried — so an
 * outage does not cost anyone the day's digest.
 */
async function mailableAccounts(userIds: readonly string[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (let i = 0; i < userIds.length; i += ACCOUNT_LOOKUPS_AT_ONCE) {
    const part = userIds.slice(i, i + ACCOUNT_LOOKUPS_AT_ONCE);
    const lookups = await Promise.all(part.map((id) => lookupAccount(id)));
    lookups.forEach((lookup, j) => {
      if (lookup.status === "error") out.add(part[j]);
      else if (lookup.status === "found" && !lookup.account.disabled && lookup.account.emailVerified && lookup.account.email) out.add(part[j]);
    });
  }
  return out;
}

/**
 * Queue the digests due now. Returns how many were queued. `catchUp` also accepts hours after the
 * digest hour on the same UTC day (the tick uses it when no tick ran in the digest hour itself).
 */
export async function queueDigests(ctx: Pick<AgentTickContext, "policy" | "now">, scope: DigestsScope = {}, opts: { catchUp?: boolean } = {}): Promise<number> {
  const { policy, now } = ctx;
  const catchUp = opts.catchUp === true;
  if (!inDigestWindow(now, policy.email.digestHourUtc, catchUp)) return 0;
  const periods = now.getUTCDay() === 1 ? ["daily", "weekly"] : ["daily"];
  let query = svc().from("email_preferences").select("user_id, digest, unsubscribed_all, last_digest_at").in("digest", periods).eq("unsubscribed_all", false);
  if (scope.userIds) query = query.in("user_id", uniqueIds(scope.userIds));
  const rows = unwrapRows(await query.order("user_id", { ascending: true }).limit(MAX_DIGESTS_PER_TICK), "load digest subscribers");
  const due = rows
    .map((row) => ({
      userId: row.user_id,
      period: digestDue({
        now,
        digestHourUtc: policy.email.digestHourUtc,
        preference: row.digest,
        unsubscribedAll: row.unsubscribed_all,
        lastDigestAt: row.last_digest_at ? new Date(row.last_digest_at) : null,
        catchUp,
      }),
    }))
    .filter((d): d is { userId: string; period: "daily" | "weekly" } => d.period !== null);
  if (due.length === 0) return 0;
  const confirmed = await mailableAccounts(due.map((d) => d.userId));
  const date = now.toISOString().slice(0, 10);
  const items: EnqueueItem[] = due
    .filter((d) => confirmed.has(d.userId))
    .map((d) => ({
      kind: "email.send",
      payload: { template: "digest", userId: d.userId, to: null, data: { date, period: d.period } },
      opts: { dedupeKey: digestEmailKey(d.userId, date), paid: false, background: true, priority: PRIORITY.background, userId: d.userId, lens: "digests", maxAttempts: 3 },
    }));
  await enqueueMany(items);
  return items.length;
}

function payloadString(payload: unknown, path: readonly string[]): string | null {
  let value: unknown = payload;
  for (const key of path) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    value = (value as Record<string, unknown>)[key];
  }
  return typeof value === "string" ? value : null;
}

/** Queue the content alerts due now. Returns how many were queued. */
export async function queueAlerts(ctx: Pick<AgentTickContext, "policy" | "now">, scope: DigestsScope = {}): Promise<number> {
  const { policy, now } = ctx;
  if (policy.email.alertsPerDay <= 0) return 0;
  const db = svc();
  let query = db.from("email_preferences").select("user_id, last_alert_at").eq("content_alerts", true).eq("unsubscribed_all", false);
  if (scope.userIds) query = query.in("user_id", uniqueIds(scope.userIds));
  const subscribers = unwrapRows(await query.order("last_alert_at", { ascending: true, nullsFirst: true }).order("user_id", { ascending: true }).limit(MAX_ALERT_CUSTOMERS_PER_TICK), "load alert subscribers");
  const date = now.toISOString().slice(0, 10);
  let queued = 0;

  for (const subscriber of subscribers) {
    const userId = subscriber.user_id;
    const [sentToday, liveJobs, follows] = await Promise.all([
      alertsSentToday(userId, now),
      db.from("jobs").select("payload, dedupe_key").eq("kind", "email.send").eq("user_id", userId).in("status", ["queued", "running"]).like("dedupe_key", "email:alert:%").limit(50),
      // Follows merges: a customer who followed a topic later merged into another follows that one.
      listUserTopics(userId),
    ]);
    const live = unwrapRows(liveJobs, "load queued alerts");
    const slots = alertSlotsLeft({ alertsPerDay: policy.email.alertsPerDay, sentToday, queuedToday: live.length });
    const topicIds = follows.map((topic) => topic.id);
    if (slots === 0 || topicIds.length === 0) continue;

    const since = alertsSince(subscriber.last_alert_at ? new Date(subscriber.last_alert_at) : null, now);
    const findings = await listFindings({ topicIds, firstSeenSince: since, order: "score", limit: 20 }, now);
    if (findings.length === 0) continue;
    const ids = findings.map((f) => f.id);
    const [dismissed, alerted] = await Promise.all([
      db.from("user_finding_state").select("finding_id").eq("user_id", userId).in("finding_id", ids).not("dismissed_at", "is", null),
      db.from("email_log").select("meta").eq("user_id", userId).eq("kind", "content_alert").eq("status", "sent").gte("created_at", new Date(now.getTime() - 7 * DAY_MS).toISOString()).limit(200),
    ]);
    const excluded = new Set<string>(unwrapRows(dismissed, "load dismissed findings").map((r) => r.finding_id));
    for (const row of unwrapRows(alerted, "load sent alerts")) {
      const key = payloadString(row.meta, ["dedupe_key"]);
      const findingId = key?.startsWith(`email:alert:${userId}:`) ? key.slice(`email:alert:${userId}:`.length) : null;
      if (findingId) excluded.add(findingId);
    }
    for (const job of live) {
      const findingId = payloadString(job.payload, ["data", "findingId"]);
      if (findingId) excluded.add(findingId);
    }

    const chosen = alertCandidates(findings, { since, excluded }).slice(0, slots);
    if (chosen.length === 0) continue;
    const used = sentToday + live.length;
    const items: EnqueueItem[] = chosen.map((findingId, i) => ({
      kind: "email.send",
      payload: { template: "contentAlert", userId, to: null, data: { findingId } },
      opts: { dedupeKey: `email:alert:${userId}:${date}:${used + i + 1}`, paid: false, background: true, priority: PRIORITY.background, userId, lens: "digests", maxAttempts: 3 },
    }));
    await enqueueMany(items);
    queued += items.length;
  }
  return queued;
}

/** The UTC day a stored digest-day row names, or null. Pure. */
export function readDigestDay(value: Json | null): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const date = value["date"];
  return typeof date === "string" ? date : null;
}

/**
 * Whether this tick queues digests: always in the digest hour; later the same UTC day only when
 * no tick queued that day's digests (a tick that ran just after the hour turned would otherwise
 * cost every customer the day's digest). Pure.
 */
export function digestPass(now: Date, digestHourUtc: number, lastPassDate: string | null): "on_time" | "catch_up" | null {
  const hour = now.getUTCHours();
  if (hour === digestHourUtc) return "on_time";
  if (hour > digestHourUtc && lastPassDate !== now.toISOString().slice(0, 10)) return "catch_up";
  return null;
}

export async function tick(ctx: AgentTickContext, scope: DigestsScope = {}): Promise<AgentTickResult> {
  const { now, policy } = ctx;
  const dayKey = scope.dayKey ?? DIGEST_DAY_KEY;
  const today = now.toISOString().slice(0, 10);
  let digests = 0;
  let pass: "on_time" | "catch_up" | null = null;
  if (now.getUTCHours() >= policy.email.digestHourUtc) {
    const stored = unwrap(await svc().from("settings").select("value").eq("key", dayKey).maybeSingle(), "load digest day");
    pass = digestPass(now, policy.email.digestHourUtc, readDigestDay(stored ? stored.value : null));
    if (pass) {
      digests = await queueDigests(ctx, scope, { catchUp: pass === "catch_up" });
      await casSetting(dayKey, now, (current) => (readDigestDay(current) === today ? null : { value: { date: today }, result: true }));
    }
  }
  ctx.signal.throwIfAborted();
  const alerts = await queueAlerts(ctx, scope);
  return {
    status: digests + alerts > 0 ? "ok" : "empty",
    summary: { digests, alerts, digest_hour: policy.email.digestHourUtc, digest_pass: pass ?? "not_due" },
  };
}
