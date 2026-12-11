import "server-only";
import { requestSweep } from "@/lib/agents/requests";
import type { Actor } from "@/lib/auth/actor";
import {
  cleanTopicName,
  followTopic,
  getTopic,
  identifyingReference,
  isUuid,
  listTopics,
  listUserTopics,
  resolveTopic,
  slugify,
  topicNameKey,
  unfollowTopic,
  type FollowedTopic,
  type LibraryTopic,
} from "@/lib/corpus";
import { AppError } from "@/lib/errors";
import { logEvent } from "@/lib/events";
import { cleanText } from "@/lib/intel/validate";
import { enqueue } from "@/lib/jobs/queue";
import { PRIORITY } from "@/lib/jobs/types";
import { buckets, takeLimit, type LimitResult } from "@/lib/limits";
import { ResearchError } from "@/lib/research/errors";
import { svc, unwrap, unwrapRows } from "@/lib/supabase/service";

/**
 * The subjects a customer follows. Demand-driven: nobody maintains topic lists — a customer names
 * a subject (or describes what they do) and the library takes it from there.
 *
 * Which topics a customer follows is private (intel.user_topics); topics themselves are shared and
 * carry only generic subject names. A customer's own words — a longer description of what they do
 * — go only into the onboarding job's payload and, from there, into their own profile: never into
 * a topic, an event, a log line or an error.
 */

/** A customer follows at most this many topics. */
export const MAX_FOLLOWED_TOPICS = 12;
/** Topic additions (subjects or descriptions) per customer per UTC day. */
export const MAX_TOPIC_ADDITIONS_PER_DAY = 10;
/** A subject this short is resolved directly; anything longer goes to the onboarding job. */
export const SHORT_SUBJECT_MAX_WORDS = 6;
export const SHORT_SUBJECT_MAX_CHARS = 60;
/** Bounds of a description of what the customer does (onboarding answer). */
export const INTERESTS_MIN_CHARS = 3;
export const INTERESTS_MAX_CHARS = 1500;
/** Topics suggested at most. */
export const MAX_SUGGESTIONS = 8;

const DAY_SECONDS = 86_400;
const ADDITIONS_RULE = { limit: MAX_TOPIC_ADDITIONS_PER_DAY, windowSeconds: DAY_SECONDS } as const;

export const TOPIC_MESSAGES = {
  empty: "Describe a subject, for example 'email marketing for online shops'.",
  identifying: "That looks like a name or a link — describe a subject instead, for example 'email marketing for online shops'.",
  tooShort: "Tell us a little more about what you create, for example 'email marketing for online shops'.",
  tooLong: `That is a bit long. Describe what you create in ${INTERESTS_MAX_CHARS.toLocaleString("en-US")} characters or fewer.`,
  tooMany: `You are following ${MAX_FOLLOWED_TOPICS} topics, the most we keep up to date for one account. Remove one to add another.`,
  daily: `You have added ${MAX_TOPIC_ADDITIONS_PER_DAY} topics today. You can add more after midnight UTC.`,
  notFound: "That topic could not be found.",
  busy: "We are still turning what you told us a moment ago into topics. Try again in a minute.",
} as const;

/** Rate-limit bucket of one customer's topic additions (account ids are not secret). */
export function topicAdditionsBucket(userId: string): string {
  return buckets.topicAdditions(userId);
}

/** Dedupe key of a customer's onboarding job: one description is worked on at a time. */
export function onboardingJobKey(userId: string): string {
  return `topics:${userId}`;
}

/* ------------------------------------------------------------------------------------------------
 * Status of followed topics
 * ---------------------------------------------------------------------------------------------- */

/**
 * ready       — the topic has current findings;
 * researching — background research on it is under way;
 * queued      — neither yet (research is waiting its turn).
 */
export type TopicStatus = "ready" | "researching" | "queued";

export type TopicProgress = { status: TopicStatus; findings: number };

/** Pure: how a topic's progress reads, from its current findings and whether research is running. */
export function topicStatusOf(findings: number, researching: boolean): TopicStatus {
  if (findings > 0) return "ready";
  return researching ? "researching" : "queued";
}

/** Topics (of these) with a background research run queued or running. */
export async function topicsBeingResearched(topicIds: readonly string[]): Promise<Set<string>> {
  const ids = topicIds.filter(isUuid);
  const out = new Set<string>();
  if (ids.length === 0) return out;
  const list = ids.join(",");
  const rows = unwrapRows(
    await svc()
      .from("research_runs")
      .select("topic_id, mission")
      .eq("origin", "agent")
      .in("status", ["queued", "running"])
      .or(`topic_id.in.(${list}),mission->>topic_id.in.(${list})`)
      .limit(500),
    "find research in progress",
  );
  const wanted = new Set(ids);
  for (const row of rows) {
    if (row.topic_id && wanted.has(row.topic_id)) out.add(row.topic_id);
    const mission = row.mission;
    if (mission && typeof mission === "object" && !Array.isArray(mission)) {
      const topicId = mission.topic_id;
      if (typeof topicId === "string" && wanted.has(topicId)) out.add(topicId);
    }
  }
  return out;
}

/** Topics counted at the same time. */
const COUNT_CONCURRENCY = 6;

/**
 * Current findings per topic, counted exactly with one count per topic. (Reading the rows and
 * tallying them, as countFindingsByTopic does, is cut off by the API's row cap of 1,000: a
 * customer's other topics could then read as having no findings.)
 */
export async function countCurrentFindings(topicIds: readonly string[], now: Date): Promise<Map<string, number>> {
  const ids = [...new Set(topicIds.filter(isUuid))];
  const out = new Map<string, number>();
  const at = now.toISOString();
  for (let i = 0; i < ids.length; i += COUNT_CONCURRENCY) {
    const counted = await Promise.all(
      ids.slice(i, i + COUNT_CONCURRENCY).map(async (id) => {
        const result = await svc()
          .from("findings")
          .select("id", { count: "exact", head: true })
          .eq("topic_id", id)
          .eq("status", "active")
          .or(`valid_until.is.null,valid_until.gt.${at}`);
        unwrap(result, "count topic findings");
        return [id, result.count ?? 0] as const;
      }),
    );
    for (const [id, count] of counted) out.set(id, count);
  }
  return out;
}

/** Status and current finding count of each topic. */
export async function topicStatuses(topicIds: readonly string[], now: Date): Promise<Map<string, TopicProgress>> {
  const ids = [...new Set(topicIds.filter(isUuid))];
  const out = new Map<string, TopicProgress>();
  if (ids.length === 0) return out;
  const [counts, live] = await Promise.all([countCurrentFindings(ids, now), topicsBeingResearched(ids)]);
  for (const id of ids) {
    const findings = counts.get(id) ?? 0;
    out.set(id, { status: topicStatusOf(findings, live.has(id)), findings });
  }
  return out;
}

/* ------------------------------------------------------------------------------------------------
 * The customer's topics
 * ---------------------------------------------------------------------------------------------- */

export type FollowSourceLabel = "onboarding" | "research" | "manual" | "inferred";

export type MyTopic = {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  status: TopicStatus;
  /** Current findings on the topic. */
  findings: number;
  /** How the customer came to follow it. */
  addedBy: FollowSourceLabel;
  followedAt: string | null;
};

function sourceLabel(source: string): FollowSourceLabel {
  return source === "onboarding" || source === "research" || source === "inferred" ? source : "manual";
}

function toMyTopic(topic: LibraryTopic, source: string, followedAt: Date | null, progress: TopicProgress | undefined): MyTopic {
  return {
    id: topic.id,
    slug: topic.slug,
    name: topic.name,
    description: topic.description,
    status: progress?.status ?? "queued",
    findings: progress?.findings ?? 0,
    addedBy: sourceLabel(source),
    followedAt: followedAt ? followedAt.toISOString() : null,
  };
}

/** The topics the customer follows, oldest first, with their status and how they were added. */
export async function listMyTopics(actor: Actor, opts: { now?: Date } = {}): Promise<MyTopic[]> {
  const now = opts.now ?? new Date();
  const followed = await listUserTopics(actor.userId);
  if (followed.length === 0) return [];
  const progress = await topicStatuses(
    followed.map((t) => t.id),
    now,
  );
  return followed.map((t) => toMyTopic(t, t.followSource, t.followedAt, progress.get(t.id)));
}

/* ------------------------------------------------------------------------------------------------
 * Adding topics
 * ---------------------------------------------------------------------------------------------- */

export type AddTopicResult =
  /** A short subject: the customer now follows this topic. */
  | {
      status: "followed";
      topic: MyTopic;
      /** True when they already followed it (nothing changed). */
      alreadyFollowing: boolean;
      /** started: research was queued; recent: the subject was researched recently; not_started: it waits for the regular schedule. */
      research: "started" | "recent" | "not_started";
    }
  /** A longer description: it is being turned into topics in the background. */
  | { status: "queued" };

/** Pure: what kind of input this is. */
export function classifyTopicInput(input: unknown): { kind: "empty" } | { kind: "subject"; text: string } | { kind: "description"; text: string } {
  const raw = cleanText(typeof input === "string" ? input : "", INTERESTS_MAX_CHARS * 4);
  const flat = raw.replace(/\s+/g, " ").trim();
  if (flat.replace(/[^\p{L}\p{N}]/gu, "").length === 0) return { kind: "empty" };
  const words = flat.split(" ").filter(Boolean).length;
  if (words <= SHORT_SUBJECT_MAX_WORDS && flat.length <= SHORT_SUBJECT_MAX_CHARS) return { kind: "subject", text: flat };
  return { kind: "description", text: raw.trim() };
}

function invalid(message: string): ResearchError {
  return new ResearchError("invalid_input", message);
}

/** A short subject as a topic name, or a customer-safe refusal. */
function subjectName(text: string): string {
  if (identifyingReference(text) !== null) throw invalid(TOPIC_MESSAGES.identifying);
  if (text.replace(/[^\p{L}\p{N}]/gu, "").length < 2) throw invalid(TOPIC_MESSAGES.empty);
  try {
    return cleanTopicName(text);
  } catch (err) {
    // After compatibility folding a reference can appear that the check above could not see.
    if (err instanceof AppError && err.code === "invalid_topic_name") throw invalid(/cannot contain/i.test(err.message) ? TOPIC_MESSAGES.identifying : TOPIC_MESSAGES.empty);
    throw err;
  }
}

/** A description of what the customer does, within bounds, or a customer-safe refusal. */
function descriptionText(input: unknown): string {
  const text = cleanText(typeof input === "string" ? input : "", INTERESTS_MAX_CHARS * 4).trim();
  if (text.replace(/\s+/g, "").length < INTERESTS_MIN_CHARS || text.replace(/[^\p{L}\p{N}]/gu, "").length === 0) throw invalid(TOPIC_MESSAGES.tooShort);
  if (text.length > INTERESTS_MAX_CHARS) throw invalid(TOPIC_MESSAGES.tooLong);
  return text;
}

function alreadyFollowed(followed: readonly FollowedTopic[], name: string): FollowedTopic | null {
  const key = topicNameKey(name);
  const slug = slugify(name);
  return followed.find((t) => t.slug === slug || topicNameKey(t.name) === key || t.aliases.some((alias) => topicNameKey(alias) === key)) ?? null;
}

async function takeAddition(userId: string): Promise<LimitResult> {
  const taken = await takeLimit(topicAdditionsBucket(userId), ADDITIONS_RULE);
  if (!taken.allowed) throw new ResearchError("allowance_reached", TOPIC_MESSAGES.daily);
  return taken;
}

/** Return an addition that did not happen (for example the subject turned out to be followed already). */
async function giveBack(userId: string, taken: LimitResult): Promise<void> {
  const bucket = topicAdditionsBucket(userId);
  try {
    const back = await takeLimit(bucket, { ...ADDITIONS_RULE, cost: -1 });
    // A new day started in between: the unit was returned to the wrong day, so undo that.
    if (back.resetAt.getTime() !== taken.resetAt.getTime()) await takeLimit(bucket, { ...ADDITIONS_RULE, cost: 1 });
  } catch {
    // The unit stays used: harmless.
  }
}

/** How many topics the customer follows (their own rows only, read through their own handle). */
async function countFollowed(actor: Actor): Promise<number> {
  const counted = await actor.db.from("user_topics").select("topic_id", { count: "exact", head: true }).eq("user_id", actor.userId);
  unwrap(counted, "count followed topics");
  return counted.count ?? 0;
}

/**
 * The description the customer's waiting or running topic job is working on ("" when its copy
 * was already cleared), or null when there is none. A second description sent while one is live
 * would be merged into that job by its dedupe key and silently lost, so callers check first.
 */
async function liveDescription(userId: string): Promise<string | null> {
  const rows = unwrapRows(
    await svc().from("jobs").select("payload").eq("kind", "topics.resolve").eq("dedupe_key", onboardingJobKey(userId)).in("status", ["queued", "running"]).limit(1),
    "check topics being added",
  );
  if (rows.length === 0) return null;
  const payload = rows[0].payload;
  return payload && typeof payload === "object" && !Array.isArray(payload) && typeof payload.text === "string" ? payload.text : "";
}

/** Queue research on a newly followed topic so the dashboard fills. Never fails the follow itself. */
async function startResearch(topic: LibraryTopic, now: Date): Promise<"started" | "recent" | "not_started"> {
  if (topic.status !== "active") return "not_started";
  try {
    const sweep = await requestSweep(topic.id, "onboarding", { now });
    if (sweep.queued) return "started";
    return sweep.reason === "fresh" ? "recent" : "not_started";
  } catch (err) {
    await logEvent("warn", "feed.topics", "Research on a newly followed topic could not be queued; the regular schedule will cover it", { topic_id: topic.id, code: err instanceof AppError ? err.code : "error" }, "topic_sweep_request_failed");
    return "not_started";
  }
}

async function followChecked(actor: Actor, topic: LibraryTopic, taken: LimitResult, now: Date): Promise<AddTopicResult> {
  const followed = await followTopic(actor.userId, topic.id, "manual");
  // Two additions at the same moment can both pass the limit check: the later one is undone.
  if ((await countFollowed(actor)) > MAX_FOLLOWED_TOPICS) {
    await unfollowTopic(actor.userId, followed.id);
    await giveBack(actor.userId, taken);
    throw invalid(TOPIC_MESSAGES.tooMany);
  }
  const research = await startResearch(followed, now);
  const progress = await topicStatuses([followed.id], now);
  return { status: "followed", topic: toMyTopic(followed, "manual", now, progress.get(followed.id)), alreadyFollowing: false, research };
}

/**
 * Add a subject the customer cares about.
 *  - A short subject (at most six words and 60 characters, no handle, link or address) is turned
 *    into a topic directly, followed, and researched so the dashboard fills.
 *  - Longer text is a description of what they do: it is handed to the onboarding job, which
 *    turns it into generic topics in the background.
 * At most MAX_FOLLOWED_TOPICS topics and MAX_TOPIC_ADDITIONS_PER_DAY additions a day.
 * Throws ResearchError (invalid_input / allowance_reached) with a message the customer can read.
 */
export async function addTopic(actor: Actor, text: unknown, opts: { now?: Date } = {}): Promise<AddTopicResult> {
  const now = opts.now ?? new Date();
  const input = classifyTopicInput(text);
  if (input.kind === "empty") throw invalid(TOPIC_MESSAGES.empty);

  if (input.kind === "description") {
    const description = descriptionText(input.text);
    return queueDescription(actor, description, "add_topic");
  }

  const name = subjectName(input.text);
  const followed = await listUserTopics(actor.userId);
  const existing = alreadyFollowed(followed, name);
  if (existing) return alreadyFollowing(existing, now);
  if (followed.length >= MAX_FOLLOWED_TOPICS) throw invalid(TOPIC_MESSAGES.tooMany);

  const taken = await takeAddition(actor.userId);
  let topic: LibraryTopic;
  try {
    topic = await resolveTopic({ name, origin: "user_demand" }, { activate: true });
  } catch (err) {
    await giveBack(actor.userId, taken);
    if (err instanceof AppError && err.code === "invalid_topic_name") throw invalid(TOPIC_MESSAGES.identifying);
    throw err;
  }
  const matched = followed.find((t) => t.id === topic.id);
  if (matched) {
    await giveBack(actor.userId, taken);
    return alreadyFollowing(matched, now);
  }
  return followChecked(actor, topic, taken, now);
}

async function alreadyFollowing(topic: FollowedTopic, now: Date): Promise<AddTopicResult> {
  const research = await startResearch(topic, now);
  const progress = await topicStatuses([topic.id], now);
  return { status: "followed", topic: toMyTopic(topic, topic.followSource, topic.followedAt, progress.get(topic.id)), alreadyFollowing: true, research };
}

/**
 * Follow an existing topic chosen from suggestions. Only active topics can be chosen this way;
 * anything else behaves as not found. Same limits as addTopic.
 */
export async function followTopicById(actor: Actor, topicId: string, opts: { now?: Date } = {}): Promise<AddTopicResult> {
  const now = opts.now ?? new Date();
  if (!isUuid(topicId)) throw new ResearchError("not_found", TOPIC_MESSAGES.notFound);
  const topic = await getTopic(topicId);
  if (!topic || topic.status !== "active") throw new ResearchError("not_found", TOPIC_MESSAGES.notFound);
  const followed = await listUserTopics(actor.userId);
  const existing = followed.find((t) => t.id === topic.id);
  if (existing) return alreadyFollowing(existing, now);
  if (followed.length >= MAX_FOLLOWED_TOPICS) throw invalid(TOPIC_MESSAGES.tooMany);
  const taken = await takeAddition(actor.userId);
  return followChecked(actor, topic, taken, now);
}

async function queueDescription(actor: Actor, text: string, source: "onboarding" | "add_topic"): Promise<AddTopicResult> {
  // One description is worked on at a time: the same words again are already on their way (no
  // second addition is counted); different words would be dropped by the job's dedupe key, so the
  // customer is told to wait instead of being told they were taken.
  const pending = await liveDescription(actor.userId);
  if (pending !== null) {
    if (pending === text) return { status: "queued" };
    throw new ResearchError("too_many_running", TOPIC_MESSAGES.busy);
  }
  if ((await countFollowed(actor)) >= MAX_FOLLOWED_TOPICS) throw invalid(TOPIC_MESSAGES.tooMany);
  await takeAddition(actor.userId);
  // The customer's words travel only in the job payload; the job stores them on their own profile.
  await enqueue("topics.resolve", { userId: actor.userId, text, source }, { dedupeKey: onboardingJobKey(actor.userId), priority: PRIORITY.onboarding, userId: actor.userId });
  return { status: "queued" };
}

/** Stop following a topic. Returns false when the customer was not following it. */
export async function removeTopic(actor: Actor, topicId: string): Promise<boolean> {
  if (!isUuid(topicId)) return false;
  return unfollowTopic(actor.userId, topicId);
}

/* ------------------------------------------------------------------------------------------------
 * Suggestions
 * ---------------------------------------------------------------------------------------------- */

export type TopicSuggestion = {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  /** related: close to a topic the customer follows; popular: followed by many customers. */
  reason: "related" | "popular";
};

/**
 * Up to MAX_SUGGESTIONS active topics the customer does not follow yet: first the ones linked to
 * the topics they follow (strongest links first), then the most-followed active topics. Never
 * candidates, paused or merged topics.
 */
export async function suggestTopics(actor: Actor, opts: { limit?: number } = {}): Promise<TopicSuggestion[]> {
  const asked = opts.limit ?? MAX_SUGGESTIONS;
  // A limit that is not a number (NaN from a query string) would otherwise disable the cap below.
  const limit = Number.isFinite(asked) ? Math.min(Math.max(Math.floor(asked), 0), MAX_SUGGESTIONS) : MAX_SUGGESTIONS;
  if (limit === 0) return [];
  const followed = await listUserTopics(actor.userId);
  const followedIds = new Set(followed.map((t) => t.id));
  const out: TopicSuggestion[] = [];
  const taken = new Set<string>();

  if (followed.length > 0) {
    const list = [...followedIds].join(",");
    const relations = unwrapRows(
      await svc()
        .from("topic_relations")
        .select("topic_id, related_topic_id, evidence_count")
        .or(`topic_id.in.(${list}),related_topic_id.in.(${list})`)
        .order("evidence_count", { ascending: false })
        .limit(300),
      "load related topics",
    );
    const strength = new Map<string, number>();
    for (const r of relations) {
      const other = followedIds.has(r.topic_id) ? r.related_topic_id : r.topic_id;
      if (followedIds.has(other)) continue;
      strength.set(other, (strength.get(other) ?? 0) + r.evidence_count);
    }
    const ordered = [...strength.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([id]) => id);
    if (ordered.length > 0) {
      const rows = unwrapRows(
        await svc().from("topics").select("id, slug, name, description").in("id", ordered.slice(0, 100)).eq("status", "active"),
        "load related topics",
      );
      const byId = new Map(rows.map((r) => [r.id, r]));
      for (const id of ordered) {
        const row = byId.get(id);
        if (!row || out.length >= limit) continue;
        out.push({ id: row.id, slug: row.slug, name: row.name, description: row.description, reason: "related" });
        taken.add(row.id);
      }
    }
  }

  if (out.length < limit) {
    const popular = await listTopics({ status: "active", orderBy: "followers", limit: limit + followedIds.size + out.length });
    for (const topic of popular) {
      if (out.length >= limit) break;
      if (followedIds.has(topic.id) || taken.has(topic.id)) continue;
      out.push({ id: topic.id, slug: topic.slug, name: topic.name, description: topic.description, reason: "popular" });
      taken.add(topic.id);
    }
  }
  return out;
}

/* ------------------------------------------------------------------------------------------------
 * Onboarding
 * ---------------------------------------------------------------------------------------------- */

/**
 * The onboarding answer ("What do you create, and for whom?"): handed to the onboarding job,
 * which resolves it into topics the customer follows and starts research on them.
 */
export async function submitInterests(actor: Actor, text: unknown, opts: { now?: Date } = {}): Promise<{ queued: true }> {
  void opts; // accepted for symmetry with the other topic functions; nothing here depends on the time
  const description = descriptionText(text);
  await queueDescription(actor, description, "onboarding");
  return { queued: true };
}

/** The customer chose to skip onboarding. A completed onboarding is never moved back. */
export async function skipOnboarding(actor: Actor): Promise<void> {
  unwrap(
    await svc().from("profiles").update({ onboarding_status: "skipped" }).eq("user_id", actor.userId).neq("onboarding_status", "completed").select("user_id"),
    "skip onboarding",
  );
}
