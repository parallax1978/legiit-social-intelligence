import "server-only";
import { lookupAccount } from "@/lib/auth/admin";
import { ensureProfileForAccount } from "@/lib/auth/profile";
import { cleanTopicName, followTopic, identifyingReference, isUuid, listUserTopics, resolveTopic } from "@/lib/corpus";
import { AppError, RetryableError, isRetryable } from "@/lib/errors";
import { logEvent } from "@/lib/events";
import { cleanText } from "@/lib/intel/validate";
import type { Policy } from "@/lib/settings/policy";
import type { Json } from "@/lib/supabase/database.types";
import { svc, unwrap } from "@/lib/supabase/service";
import { resolveTopics, type TopicGuidance } from "@/lib/xai";
import { requestSweep } from "./requests";

/**
 * Onboarding (job `topics.resolve`): turns what a customer says they care about into generic
 * topics they follow, and starts research on a few of them.
 *
 * The customer's own words are private. They are stored only in their own profile
 * (business_context); the topics are generic subject names chosen by the model and checked by the
 * library, and the focus summary stays in the profile. Nothing here writes the text, the summary
 * or anything derived from them to shared tables, events, job results or errors.
 */

/** Topics followed from one onboarding text. */
export const MAX_ONBOARDING_TOPICS = 5;
/** Topics researched straight away after onboarding. */
export const MAX_ONBOARDING_SWEEPS = 3;
/** The most topics one customer follows (the same limit as the topic screens). */
export const MAX_FOLLOWED_BY_CUSTOMER = 12;
const MAX_TEXT = 2000;
const MAX_FOCUS_SUMMARY = 800;

export type TextGate = { ok: true; text: string } | { ok: false; reason: "empty" | "too_short" | "only_references" };

/**
 * Is there anything in the text worth asking about? Under three characters, or nothing but
 * links, handles and email addresses, is not: no provider call is made for it. Pure.
 */
export function onboardingTextGate(input: unknown): TextGate {
  const text = cleanText(typeof input === "string" ? input : "", MAX_TEXT).replace(/[ \t]+/g, " ").trim();
  if (text === "") return { ok: false, reason: "empty" };
  if (text.replace(/\s+/g, "").length < 3) return { ok: false, reason: "too_short" };
  const words = text.split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word) && identifyingReference(word) === null);
  if (words.join("").replace(/[^\p{L}\p{N}]/gu, "").length < 3) return { ok: false, reason: "only_references" };
  return { ok: true, text };
}

/** The topic names a resolution may follow: generic subject names only, without duplicates. Pure. */
export function acceptableTopics(topics: readonly TopicGuidance[], max: number = MAX_ONBOARDING_TOPICS): TopicGuidance[] {
  const out: TopicGuidance[] = [];
  const seen = new Set<string>();
  for (const topic of topics) {
    let name: string;
    try {
      name = cleanTopicName(topic.name);
    } catch {
      continue;
    }
    if (identifyingReference(name) !== null) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...topic, name });
    if (out.length >= max) break;
  }
  return out;
}

/** Merge the private focus summary into the stored focus object, keeping its other fields. Pure. */
export function mergeFocus(existing: Json, summary: string): NonNullable<Json> {
  const base = existing && typeof existing === "object" && !Array.isArray(existing) ? existing : {};
  const clean = summary.replace(/\s+/g, " ").trim().slice(0, MAX_FOCUS_SUMMARY);
  return clean === "" ? base : { ...base, summary: clean };
}

export type OnboardingContext = {
  policy: Policy;
  now: Date;
  jobId?: string | null;
  signal?: AbortSignal;
  /** True on the job's final attempt: a provider failure then ends onboarding as "skipped". */
  isLastAttempt?: boolean;
  /**
   * "add_topic": a description typed into "add a topic" after onboarding. It follows topics within
   * the customer's limit and never replaces their onboarding answer or onboarding status.
   */
  source?: "onboarding" | "add_topic";
};

export type OnboardingResult = {
  status: "completed" | "skipped" | "already_done";
  reason?: string;
  topicsFollowed: number;
  sweepsQueued: number;
  costUsd: number;
};

function outcome(status: OnboardingResult["status"], extra: Partial<OnboardingResult> = {}): OnboardingResult {
  return { status, topicsFollowed: 0, sweepsQueued: 0, costUsd: 0, ...extra };
}

async function setStatus(userId: string, status: "completed" | "skipped", patch: { focus?: NonNullable<Json>; business_context?: string } = {}): Promise<void> {
  const db = svc();
  const update = db.from("profiles").update({ ...patch, onboarding_status: status }).eq("user_id", userId);
  // A customer who already finished onboarding is never moved back to "skipped".
  unwrap(await (status === "skipped" ? update.neq("onboarding_status", "completed") : update), "save onboarding status");
}

/**
 * Resolve one customer's onboarding text into followed topics. Idempotent: the same text for a
 * customer whose onboarding is complete changes nothing and calls nothing; a repeated run follows
 * nothing twice (following is idempotent) and queues nothing twice (sweeps are deduplicated, and
 * a topic that was just researched is not researched again).
 */
export async function resolveOnboarding(userId: string, input: string, ctx: OnboardingContext): Promise<OnboardingResult> {
  if (!isUuid(userId)) return outcome("skipped", { reason: "invalid" });
  // An account that cannot be read right now is not a missing account: try again, and on the last
  // attempt let the customer carry on without onboarding topics rather than stay stuck.
  const lookup = await lookupAccount(userId);
  if (lookup.status === "error") {
    if (!ctx.isLastAttempt) throw new RetryableError("The account could not be checked; try again", { code: "account_unavailable", delaySeconds: 60 });
    await setStatus(userId, "skipped");
    return outcome("skipped", { reason: "account_unavailable" });
  }
  if (lookup.status === "missing" || lookup.account.disabled) return outcome("skipped", { reason: "no_account" });
  const profile = await ensureProfileForAccount(userId);

  const addingTopic = ctx.source === "add_topic";
  const gate = onboardingTextGate(input);
  if (!gate.ok) {
    if (!addingTopic) await setStatus(userId, "skipped");
    return outcome("skipped", { reason: gate.reason });
  }
  if (!addingTopic && profile.onboarding_status === "completed" && profile.business_context === gate.text) return outcome("already_done");

  // Room left under the customer's follow limit; a description typed later never goes past it.
  const alreadyFollowed = new Set((await listUserTopics(userId)).map((t) => t.id));
  const room = MAX_FOLLOWED_BY_CUSTOMER - alreadyFollowed.size;
  if (addingTopic && room <= 0) return outcome("skipped", { reason: "follow_limit" });

  // The onboarding answer: the customer's own words, stored on their own profile row and nowhere else.
  if (!addingTopic) unwrap(await svc().from("profiles").update({ business_context: gate.text }).eq("user_id", userId), "save business context");

  let resolved: Awaited<ReturnType<typeof resolveTopics>>;
  try {
    ctx.signal?.throwIfAborted();
    resolved = await resolveTopics(
      { origin: "user", userId, jobId: ctx.jobId ?? null, signal: ctx.signal },
      { model: ctx.policy.models.light, text: gate.text, max: MAX_ONBOARDING_TOPICS },
    );
  } catch (err) {
    if (ctx.isLastAttempt || !isRetryable(err)) {
      // Never leave the customer stuck: they can add topics themselves later.
      if (!addingTopic) await setStatus(userId, "skipped");
      await logEvent("warn", "agents.onboarding", "Onboarding topics could not be resolved; onboarding was marked skipped", { code: err instanceof AppError ? err.code : "error" }, "onboarding_skipped");
      return outcome("skipped", { reason: "unavailable" });
    }
    throw err;
  }

  const topics = acceptableTopics(resolved.data.topics);
  const followed: string[] = [];
  for (const guidance of topics) {
    const newFollows = followed.filter((id) => !alreadyFollowed.has(id)).length;
    if (newFollows >= Math.max(room, 0)) break;
    let topicId: string;
    try {
      const topic = await resolveTopic(
        { name: guidance.name, description: guidance.description, scope: guidance.scope, include: guidance.include, exclude: guidance.exclude, origin: "onboarding" },
        { activate: true },
      );
      topicId = topic.id;
    } catch (err) {
      if (err instanceof AppError && err.code === "invalid_topic_name") continue;
      throw err;
    }
    const topic = await followTopic(userId, topicId, "onboarding");
    if (!followed.includes(topic.id)) followed.push(topic.id);
  }

  if (followed.length === 0) {
    if (!addingTopic) await setStatus(userId, "skipped");
    return outcome("skipped", { reason: room <= 0 ? "follow_limit" : "no_topics", costUsd: resolved.costUsd });
  }

  // Research starts before onboarding is marked complete, so a run that stops in between is
  // finished by the retry (sweeps are deduplicated and skipped for freshly covered topics).
  let sweepsQueued = 0;
  for (const topicId of followed.slice(0, MAX_ONBOARDING_SWEEPS)) {
    const sweep = await requestSweep(topicId, "onboarding", { now: ctx.now });
    if (sweep.queued) sweepsQueued++;
  }
  if (!addingTopic) await setStatus(userId, "completed", { focus: mergeFocus(profile.focus, resolved.data.focus_summary) });
  return outcome("completed", { topicsFollowed: followed.length, sweepsQueued, costUsd: resolved.costUsd });
}
