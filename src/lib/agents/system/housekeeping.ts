import "server-only";
import { refreshTopicCounters, touchCreatorCounters, uniqueIds } from "@/lib/corpus";
import { expireFindings, countFindingsByTopic } from "@/lib/feed/store";
import { PUBLIC_TOPIC_MIN_QUALIFIED_POSTS, creatorIsSubstantial, topicIsSubstantial } from "@/lib/feed/substance";
import { parseHandle } from "@/lib/creators/handles";
import type { Json } from "@/lib/supabase/database.types";
import { svc, unwrap, unwrapRows } from "@/lib/supabase/service";
import { casSetting } from "./explorer";
import type { AgentTickContext, AgentTickResult } from "./index";

/**
 * Housekeeping (unpaid, cheap, idempotent): expires findings, once a day decays topic demand,
 * recounts what was touched and keeps public pages to the substance rules; and every tick it
 * deletes finished jobs older than 14 days and rate-limit windows that ended more than two days
 * ago. Only rows in schema intel, always in bounded batches.
 */

const DAY_MS = 86_400_000;
export const HOUSEKEEPING_DAY_KEY = "housekeeping_day";
/** A daily pass that has said "running" this long is taken to have died. */
const DAILY_STALE_MS = 30 * 60_000;
const FINISHED_JOB_DAYS = 14;
/** Rate-limit windows last at most a day, so one that started 3 days ago ended over 2 days ago. */
const RATE_WINDOW_KEEP_DAYS = 3;
const DELETE_BATCH = 500;
const MAX_BATCHES = 10;
const MAX_TOPICS = 2000;
const MAX_CREATORS = 5000;
const CREATOR_BATCH = 200;

/* ------------------------------------------------------------------------------------------------
 * The once-a-day gate
 * ---------------------------------------------------------------------------------------------- */

export type DailyState = { date: string; status: "running" | "done"; at: string };

/** Read the stored gate; anything unreadable counts as "not done". Pure. */
export function readDaily(value: Json | null): DailyState | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { date, status, at } = value as Record<string, Json | undefined>;
  if (typeof date !== "string" || (status !== "running" && status !== "done") || typeof at !== "string") return null;
  return { date, status, at };
}

/** May the daily pass start now? Not when today's ran or is running (unless that run died). Pure. */
export function dailyDue(state: DailyState | null, now: Date): boolean {
  const today = now.toISOString().slice(0, 10);
  if (!state || state.date !== today) return true;
  if (state.status === "done") return false;
  const started = Date.parse(state.at);
  return !Number.isFinite(started) || now.getTime() - started > DAILY_STALE_MS;
}

/** Claim today's daily pass. Returns what the gate said before (null on a first run), or "busy". */
async function claimDaily(now: Date, key: string): Promise<{ previous: DailyState | null } | "busy"> {
  const claimed = await casSetting<{ previous: DailyState | null }>(key, now, (current) => {
    const state = readDaily(current);
    if (!dailyDue(state, now)) return null;
    return { value: { date: now.toISOString().slice(0, 10), status: "running", at: now.toISOString() }, result: { previous: state } };
  });
  return claimed === null ? "busy" : claimed;
}

/** Mark today's pass done, or on failure put back what the gate said before (so the next tick tries again). */
async function settleDaily(now: Date, key: string, ok: boolean, previous: DailyState | null): Promise<void> {
  await casSetting(key, now, (current) => {
    const state = readDaily(current);
    if (!state || state.status !== "running" || state.at !== now.toISOString()) return null; // not ours any more
    const value: NonNullable<Json> = ok
      ? { date: state.date, status: "done", at: now.toISOString() }
      : previous
        ? { date: previous.date, status: previous.status, at: previous.at }
        : { date: "", status: "done", at: now.toISOString() };
    return { value, result: true };
  });
}

/* ------------------------------------------------------------------------------------------------
 * Daily steps
 * ---------------------------------------------------------------------------------------------- */

/** Recount the topics touched in the last day (or the given ones). Returns how many were recounted. */
export async function refreshTouchedTopics(now: Date, minRelevance: number, topicIds?: readonly string[]): Promise<number> {
  let ids: string[];
  if (topicIds) ids = uniqueIds(topicIds);
  else {
    const since = new Date(now.getTime() - DAY_MS).toISOString();
    const rows = unwrapRows(
      await svc().from("topics").select("id").in("status", ["active", "candidate"]).gte("updated_at", since).order("updated_at", { ascending: false }).limit(MAX_TOPICS),
      "load recently touched topics",
    );
    ids = rows.map((r) => r.id);
  }
  let done = 0;
  for (let i = 0; i < ids.length; i += 4) {
    const results = await Promise.all(ids.slice(i, i + 4).map((id) => refreshTopicCounters(id, { minRelevance })));
    done += results.filter((r) => r !== null).length;
  }
  return done;
}

/** Recount the creators touched in the last day (or the given ones), in batches. Returns how many. */
export async function refreshTouchedCreators(now: Date, creatorIds?: readonly string[]): Promise<number> {
  let ids: string[];
  if (creatorIds) ids = uniqueIds(creatorIds);
  else {
    const since = new Date(now.getTime() - DAY_MS).toISOString();
    const rows = unwrapRows(
      await svc().from("creators").select("id").eq("status", "active").or(`last_seen_at.gte.${since},updated_at.gte.${since}`).order("id", { ascending: true }).limit(MAX_CREATORS),
      "load recently touched creators",
    );
    ids = rows.map((r) => r.id);
  }
  for (let i = 0; i < ids.length; i += CREATOR_BATCH) await touchCreatorCounters(ids.slice(i, i + CREATOR_BATCH));
  return ids.length;
}

export type PublicChange = { madePublic: number; madePrivate: number };

/** Topics whose public flag should change: substantial ones become public, the rest stop being public. */
async function maintainTopicPages(now: Date, topicIds?: readonly string[]): Promise<PublicChange> {
  const db = svc();
  type Row = { id: string; status: string; qualified_post_count: number; is_public: boolean };
  let rows: Row[];
  if (topicIds) {
    rows = unwrapRows(await db.from("topics").select("id, status, qualified_post_count, is_public").in("id", uniqueIds(topicIds)), "load topics for public pages");
  } else {
    const [publicRows, possible] = await Promise.all([
      db.from("topics").select("id, status, qualified_post_count, is_public").eq("is_public", true).limit(MAX_TOPICS),
      db.from("topics").select("id, status, qualified_post_count, is_public").eq("is_public", false).eq("status", "active").gte("qualified_post_count", PUBLIC_TOPIC_MIN_QUALIFIED_POSTS).limit(MAX_TOPICS),
    ]);
    rows = [...unwrapRows(publicRows, "load public topics"), ...unwrapRows(possible, "load topics that may become public")];
  }
  const findings = await countFindingsByTopic(
    rows.map((r) => r.id),
    now,
  );
  const change: PublicChange = { madePublic: 0, madePrivate: 0 };
  for (const row of rows) {
    const should = topicIsSubstantial({ status: row.status, qualifiedPosts: row.qualified_post_count, activeFindings: findings.get(row.id) ?? 0 });
    if (should === row.is_public) continue;
    const updated = unwrapRows(await db.from("topics").update({ is_public: should }).eq("id", row.id).eq("is_public", row.is_public).select("id"), "update topic page");
    if (updated.length === 0) continue;
    if (should) change.madePublic++;
    else change.madePrivate++;
  }
  return change;
}

/**
 * Handles (lower case) under an open or completed removal request. References are read with the
 * same parser the creator pages use, so every form a request may hold ("name", "@name",
 * "x.com/name", a full profile or post link) hides the account here too.
 */
async function handlesUnderRemoval(): Promise<Set<string>> {
  const rows = unwrapRows(await svc().from("removal_requests").select("kind, reference").in("status", ["open", "done"]).limit(10_000), "load removal requests");
  const out = new Set<string>();
  for (const row of rows) {
    if (row.kind !== "creator") continue;
    const handle = parseHandle(row.reference);
    if (handle) out.add(handle);
  }
  return out;
}

/** Creators whose public flag should change, under the same rules. */
async function maintainCreatorPages(creatorIds?: readonly string[]): Promise<PublicChange> {
  const db = svc();
  type Row = { id: string; handle: string; status: string; is_public: boolean; latest_baseline_id: string | null };
  let rows: Row[];
  if (creatorIds) {
    rows = unwrapRows(await db.from("creators").select("id, handle, status, is_public, latest_baseline_id").in("id", uniqueIds(creatorIds)), "load creators for public pages");
  } else {
    const [publicRows, reported] = await Promise.all([
      db.from("creators").select("id, handle, status, is_public, latest_baseline_id").eq("is_public", true).limit(MAX_CREATORS),
      db.from("creator_reports").select("creator_id").eq("status", "complete").not("creator_id", "is", null).order("created_at", { ascending: false }).limit(MAX_CREATORS),
    ]);
    rows = unwrapRows(publicRows, "load public creators");
    const known = new Set(rows.map((r) => r.id));
    const extra = [...new Set(unwrapRows(reported, "load completed creator reports").map((r) => r.creator_id).filter((id): id is string => typeof id === "string" && !known.has(id)))];
    for (let i = 0; i < extra.length; i += 100) {
      rows.push(...unwrapRows(await db.from("creators").select("id, handle, status, is_public, latest_baseline_id").in("id", extra.slice(i, i + 100)).eq("is_public", false), "load reported creators"));
    }
  }
  if (rows.length === 0) return { madePublic: 0, madePrivate: 0 };

  const removal = await handlesUnderRemoval();
  const ids = rows.map((r) => r.id);
  const reported = new Set<string>();
  const reliability = new Map<string, "reliable" | "limited" | "insufficient">();
  const measured = new Map<string, number>();
  for (let i = 0; i < ids.length; i += 100) {
    const part = ids.slice(i, i + 100);
    const baselineIds = rows.slice(i, i + 100).map((r) => r.latest_baseline_id).filter((id): id is string => id !== null);
    const [reports, baselines] = await Promise.all([
      db.from("creator_reports").select("creator_id").in("creator_id", part).eq("status", "complete").limit(5000),
      baselineIds.length > 0 ? db.from("creator_baselines").select("id, creator_id, reliability").in("id", baselineIds) : Promise.resolve({ data: [], error: null }),
    ]);
    for (const row of unwrapRows(reports, "load creator reports")) if (row.creator_id) reported.add(row.creator_id);
    for (const row of unwrapRows(baselines, "load creator baselines")) {
      if (row.reliability === "reliable" || row.reliability === "limited" || row.reliability === "insufficient") reliability.set(row.creator_id, row.reliability);
    }
    // Measured posts: active posts with an observed view count, counted per creator in pages.
    let after: string | null = null;
    for (;;) {
      const base = db.from("posts").select("id, creator_id").in("creator_id", part).eq("status", "active").not("views", "is", null);
      const page: { id: string; creator_id: string }[] = unwrapRows(await (after ? base.gt("id", after) : base).order("id", { ascending: true }).limit(1000), "count measured posts");
      for (const row of page) measured.set(row.creator_id, (measured.get(row.creator_id) ?? 0) + 1);
      if (page.length < 1000) break;
      after = page[page.length - 1].id;
    }
  }

  const change: PublicChange = { madePublic: 0, madePrivate: 0 };
  for (const row of rows) {
    const should =
      !removal.has(row.handle.toLowerCase()) &&
      creatorIsSubstantial({
        status: row.status,
        hasCompletedReport: reported.has(row.id),
        baselineReliability: reliability.get(row.id) ?? null,
        measuredPosts: measured.get(row.id) ?? 0,
      });
    if (should === row.is_public) continue;
    const updated = unwrapRows(await db.from("creators").update({ is_public: should }).eq("id", row.id).eq("is_public", row.is_public).select("id"), "update creator page");
    if (updated.length === 0) continue;
    if (should) change.madePublic++;
    else change.madePrivate++;
  }
  return change;
}

/**
 * Keep public pages to the substance rules: a page becomes public only with substance and stops
 * being public when it loses it; a creator under an open or completed removal request is never
 * public. Without ids: every public page and every page that may have become substantial.
 */
export async function maintainPublicPages(now: Date, scope: { topicIds?: readonly string[]; creatorIds?: readonly string[] } = {}): Promise<{ topics: PublicChange; creators: PublicChange }> {
  const scoped = scope.topicIds !== undefined || scope.creatorIds !== undefined;
  const topics = !scoped || scope.topicIds ? await maintainTopicPages(now, scope.topicIds) : { madePublic: 0, madePrivate: 0 };
  const creators = !scoped || scope.creatorIds ? await maintainCreatorPages(scope.creatorIds) : { madePublic: 0, madePrivate: 0 };
  return { topics, creators };
}

/* ------------------------------------------------------------------------------------------------
 * Every tick
 * ---------------------------------------------------------------------------------------------- */

/** Delete finished jobs older than 14 days, in bounded batches. Returns how many. */
export async function purgeFinishedJobs(now: Date): Promise<number> {
  const before = new Date(now.getTime() - FINISHED_JOB_DAYS * DAY_MS).toISOString();
  const db = svc();
  let deleted = 0;
  for (let batch = 0; batch < MAX_BATCHES; batch++) {
    const rows = unwrapRows(
      await db.from("jobs").select("id").in("status", ["done", "failed", "dead", "cancelled"]).lt("finished_at", before).order("finished_at", { ascending: true }).limit(DELETE_BATCH),
      "find old finished jobs",
    );
    if (rows.length === 0) break;
    const gone = unwrapRows(
      await db.from("jobs").delete().in("id", rows.map((r) => r.id)).in("status", ["done", "failed", "dead", "cancelled"]).select("id"),
      "delete old finished jobs",
    );
    deleted += gone.length;
    if (rows.length < DELETE_BATCH) break;
  }
  return deleted;
}

type LooseRpc = { rpc: (fn: string, args?: Record<string, unknown>) => PromiseLike<{ data: unknown; error: { code?: string; message: string } | null }> };

/** Function-not-found errors from PostgREST / Postgres: the migration that adds it is not applied. */
function missingFunction(error: { code?: string; message: string }): boolean {
  return error.code === "PGRST202" || error.code === "42883";
}

/**
 * Delete rate-limit windows that ended more than two days ago. Uses intel.purge_rate_limits()
 * when the database has it, else deletes in bounded batches here. Returns how many rows, when known.
 */
export async function purgeRateLimits(now: Date): Promise<number> {
  const db = svc();
  const loose = db as unknown as LooseRpc;
  const called = await loose.rpc("purge_rate_limits");
  if (!called.error) return typeof called.data === "number" && Number.isFinite(called.data) ? called.data : 0;
  if (!missingFunction(called.error)) unwrap({ data: null, error: called.error }, "purge rate limits");

  const before = new Date(now.getTime() - RATE_WINDOW_KEEP_DAYS * DAY_MS).toISOString();
  let deleted = 0;
  for (let batch = 0; batch < MAX_BATCHES; batch++) {
    const rows = unwrapRows(await db.from("rate_limits").select("bucket").lt("window_start", before).order("window_start", { ascending: true }).limit(DELETE_BATCH), "find old rate limits");
    if (rows.length === 0) break;
    const buckets = [...new Set(rows.map((r) => r.bucket))];
    const gone = unwrapRows(await db.from("rate_limits").delete().in("bucket", buckets).lt("window_start", before).select("bucket"), "delete old rate limits");
    deleted += gone.length;
    if (rows.length < DELETE_BATCH) break;
  }
  return deleted;
}

/**
 * Finished onboarding jobs keep the customer's words in their payload until the job row is
 * deleted; once a job has finished they are no longer needed, so they are blanked. Returns how many.
 */
export async function scrubFinishedOnboardingJobs(): Promise<number> {
  const db = svc();
  const rows = unwrapRows(
    await db.from("jobs").select("id, payload").eq("kind", "topics.resolve").in("status", ["done", "failed", "dead", "cancelled"]).neq("payload->>text", "").limit(200),
    "find finished onboarding jobs",
  );
  let scrubbed = 0;
  for (const row of rows) {
    const payload = row.payload && typeof row.payload === "object" && !Array.isArray(row.payload) ? row.payload : {};
    const userId = typeof payload["userId"] === "string" ? payload["userId"] : "";
    const updated = unwrapRows(
      await db.from("jobs").update({ payload: { userId, text: "" } }).eq("id", row.id).in("status", ["done", "failed", "dead", "cancelled"]).select("id"),
      "blank onboarding job text",
    );
    scrubbed += updated.length;
  }
  return scrubbed;
}

/* ------------------------------------------------------------------------------------------------
 * The tick
 * ---------------------------------------------------------------------------------------------- */

/** Tests: keep the once-a-day gate under another settings key. */
export type HousekeepingScope = { dailyKey?: string };

export async function tick(ctx: AgentTickContext, scope: HousekeepingScope = {}): Promise<AgentTickResult> {
  const { policy, now } = ctx;
  const summary: Record<string, number | string> = { findings_expired: await expireFindings(now) };

  const dailyKey = scope.dailyKey ?? HOUSEKEEPING_DAY_KEY;
  const claim = await claimDaily(now, dailyKey);
  if (claim === "busy") summary.daily = "already done today";
  else {
    let ok = false;
    try {
      const decayed = unwrap(await svc().rpc("decay_topic_demand"), "decay topic demand");
      summary.topics_decayed = typeof decayed === "number" ? decayed : 0;
      ctx.signal.throwIfAborted();
      summary.topics_recounted = await refreshTouchedTopics(now, policy.sources.minRelevance);
      ctx.signal.throwIfAborted();
      summary.creators_recounted = await refreshTouchedCreators(now);
      ctx.signal.throwIfAborted();
      const pages = await maintainPublicPages(now);
      summary.topics_made_public = pages.topics.madePublic;
      summary.topics_made_private = pages.topics.madePrivate;
      summary.creators_made_public = pages.creators.madePublic;
      summary.creators_made_private = pages.creators.madePrivate;
      summary.daily = "done";
      ok = true;
    } finally {
      await settleDaily(now, dailyKey, ok, claim.previous);
    }
  }

  summary.jobs_deleted = await purgeFinishedJobs(now);
  summary.rate_limits_deleted = await purgeRateLimits(now);
  summary.onboarding_jobs_blanked = await scrubFinishedOnboardingJobs();

  const changed = Object.entries(summary).some(([key, value]) => typeof value === "number" && value > 0 && key !== "topics_recounted" && key !== "creators_recounted");
  return { status: changed || summary.daily === "done" ? "ok" : "empty", summary };
}
