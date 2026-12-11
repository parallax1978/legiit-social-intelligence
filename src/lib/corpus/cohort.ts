import "server-only";
import type { Cohort } from "@/lib/intel/types";
import type { Policy } from "@/lib/settings/policy";
import { getPolicy } from "@/lib/settings/store";
import { svc, unwrap } from "@/lib/supabase/service";
import { QUALIFIED_CLASSES, isUuid, parseCohort, toDate } from "./mappers";

/**
 * Niche statistics: what "normal reach" looks like for the posts we hold on a topic.
 * The qualification engine blends them with its general prior; a topic we have measured
 * little of leans on the prior, and a topic with no sample at all uses the prior alone.
 */

/** A stored distribution is reused for this long before it is measured again. */
export const COHORT_FRESH_HOURS = 6;
const MAX_WINDOW_DAYS = 60;

/** The look-back window niche statistics are measured over: twice the collection window, at most 60 days. */
export function cohortWindowDays(policy: Policy): number {
  return Math.max(1, Math.min(policy.collection.lookbackDays * 2, MAX_WINDOW_DAYS));
}

/**
 * The reach distribution of on-topic posts for a topic, or null when the topic has no usable
 * sample (the engine then falls back to its prior).
 *
 * The stored distribution is returned when it was computed less than six hours before `now`;
 * otherwise it is measured again in the database (active, on-topic, comparable posts with an
 * observed view count inside the window), stored on the topic and returned.
 */
export async function getCohort(topicId: string, policy: Policy, now: Date): Promise<Cohort | null> {
  if (!isUuid(topicId)) return null;
  const db = svc();
  const rows = unwrap(await db.from("topics").select("id, cohort, cohort_computed_at").eq("id", topicId).limit(1), "load topic cohort") ?? [];
  if (rows.length === 0) return null;

  const computedAt = toDate(rows[0].cohort_computed_at);
  if (computedAt && now.getTime() - computedAt.getTime() < COHORT_FRESH_HOURS * 3_600_000) return parseCohort(rows[0].cohort);

  const fresh = unwrap(
    await db.rpc("compute_topic_cohort", { p_topic_id: topicId, p_window_days: cohortWindowDays(policy), p_min_relevance: policy.sources.minRelevance }),
    "compute topic cohort",
  );
  // Stored even when empty, so an unmeasurable topic is not measured again on every call.
  unwrap(await db.from("topics").update({ cohort: fresh ?? null, cohort_computed_at: now.toISOString() }).eq("id", topicId), "store topic cohort");
  return parseCohort(fresh);
}

/**
 * Recount what the library holds on a topic:
 *   post_count            active posts judged on-topic (relevance at or above the policy minimum)
 *   qualified_post_count  those of them in any class other than "Low reach"
 */
export async function refreshTopicCounters(topicId: string, opts: { minRelevance?: number } = {}): Promise<{ postCount: number; qualifiedPostCount: number } | null> {
  if (!isUuid(topicId)) return null;
  const minRelevance = typeof opts.minRelevance === "number" && Number.isFinite(opts.minRelevance) ? opts.minRelevance : (await getPolicy()).sources.minRelevance;
  const db = svc();
  const onTopic = () =>
    db.from("post_topics").select("post_id, posts!inner(id)", { count: "exact", head: true }).eq("topic_id", topicId).gte("relevance", minRelevance).eq("posts.status", "active");
  const [all, qualified] = await Promise.all([onTopic(), onTopic().in("posts.classification", [...QUALIFIED_CLASSES])]);
  unwrap(all, "count topic posts");
  unwrap(qualified, "count qualified topic posts");
  const counts = { postCount: all.count ?? 0, qualifiedPostCount: qualified.count ?? 0 };
  const updated =
    unwrap(
      await db.from("topics").update({ post_count: counts.postCount, qualified_post_count: counts.qualifiedPostCount }).eq("id", topicId).select("id"),
      "store topic counters",
    ) ?? [];
  return updated.length > 0 ? counts : null;
}
