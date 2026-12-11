import "server-only";
import { FatalError } from "@/lib/errors";
import { assessPost } from "@/lib/intel/qualify";
import type { Assessment } from "@/lib/intel/types";
import { EvidenceItemSchema, type EvidenceItem } from "@/lib/research/types";
import type { Policy } from "@/lib/settings/policy";
import { svc, unwrap } from "@/lib/supabase/service";
import { getLatestBaselines } from "./baselines";
import { getCohort } from "./cohort";
import { mapChunks } from "./mappers";
import { getPostFacts } from "./posts";
import type { LibraryPost, PostAnalysis } from "./types";

const WRITE_CHUNK = 200;

/**
 * Classify stored posts with the shared qualification engine and remember the result.
 *
 * This function is the ONLY place the application classifies stored posts. For each post it
 * gathers what the engine needs — the post's numbers and earlier observations, the creator's
 * latest baseline (the engine itself removes the evaluated post from it) and the reach
 * statistics of the topic the post is being judged in (none → the engine's general prior) —
 * calls `assessPost`, and stores class, assessment, score and time on the post.
 *
 * Posts that are unknown or not active are skipped and absent from the result.
 * The stored assessment reflects the topic it was last judged in.
 */
export async function assessPosts(postIds: readonly string[], ctx: { topicId: string | null; policy: Policy; now: Date }): Promise<Map<string, Assessment>> {
  const out = new Map<string, Assessment>();
  const known = await getPostFacts(postIds);
  if (known.size === 0) return out;

  const creatorIds = [...new Set([...known.values()].map((k) => k.post.creatorId))];
  const [baselines, cohort] = await Promise.all([getLatestBaselines(creatorIds), ctx.topicId ? getCohort(ctx.topicId, ctx.policy, ctx.now) : Promise.resolve(null)]);

  const assessedAt = ctx.now.toISOString();
  const rows = [];
  for (const [id, { post, facts }] of known) {
    const assessment = assessPost(facts, {
      baseline: baselines.get(post.creatorId)?.baseline ?? null,
      cohort,
      rules: ctx.policy.qualification,
      now: ctx.now,
    });
    out.set(id, assessment);
    rows.push({
      id,
      // Identity columns travel with the row because the batch is written as one upsert keyed on
      // the id; they are the stored values, read a moment ago, and never change for a post.
      platform_post_id: post.platformPostId,
      creator_id: post.creatorId,
      url: post.url,
      posted_at: post.postedAt.toISOString(),
      classification: assessment.classification,
      assessment,
      assessed_at: assessedAt,
      performance_score: assessment.score,
    });
  }

  const db = svc();
  await mapChunks(rows, WRITE_CHUNK, async (part) => {
    unwrap(await db.from("posts").upsert(part, { onConflict: "id" }), "store post assessments");
    return [];
  });
  return out;
}

/**
 * A frozen snapshot of one stored post, as evidence for a report or a finding.
 * The post must have been assessed: evidence without a classification does not exist.
 * `performance` is the engine's one factual sentence; nothing here is an interpretation
 * except the optional `analysis`, which is always presented as one.
 */
export function toEvidenceItem(
  post: LibraryPost,
  extras: { alias: string; relevance: number | null; role: "example" | "emerging" | "discussion"; analysis?: PostAnalysis | null },
): EvidenceItem {
  const a = post.assessment;
  if (!a) throw new FatalError("A post without an assessment cannot be used as evidence", { code: "post_not_assessed" });
  const relevance = typeof extras.relevance === "number" && Number.isFinite(extras.relevance) ? Math.min(Math.max(extras.relevance, 0), 1) : null;
  const analysis = extras.analysis ?? null;

  const item: EvidenceItem = {
    alias: extras.alias,
    post_id: post.id,
    platform: "x",
    platform_post_id: post.platformPostId,
    url: post.url,
    handle: post.handle,
    display_name: post.displayName,
    followers: post.followers,
    text: post.text,
    post_type: post.postType,
    media_type: post.mediaType,
    posted_at: post.postedAt.toISOString(),
    observed_at: post.observedAt ? post.observedAt.toISOString() : null,
    metrics: { ...post.metrics },
    classification: a.classification,
    score: a.score,
    performance: a.summary,
    facts: {
      age_hours: a.facts.ageHours,
      engagement_rate: a.facts.engagementRate,
      follower_reach: a.facts.followerReach,
      baseline_median_views: a.facts.baselineMedianViews,
      baseline_sample: a.facts.baselineSample,
      baseline_reliability: a.facts.baselineReliability,
      outlier_ratio: a.facts.outlierRatio,
      niche_percentile: a.facts.nichePercentile,
      observed_velocity: a.facts.observedVelocity,
      observation_count: post.observationCount,
    },
    flags: {
      typical_for_account: a.flags.typicalForAccount,
      large_account_unverified: a.flags.largeAccountUnverified,
      still_growing: a.flags.stillGrowing,
      exceptional: a.flags.exceptional,
      small_account: a.flags.smallAccount,
      views_unavailable: a.flags.viewsUnavailable,
      weak_engagement: a.flags.weakEngagement,
    },
    relevance,
    role: extras.role,
    analysis: analysis ? { hook: analysis.hook, hook_type: analysis.hookType, format: analysis.format, angle: analysis.angle } : null,
    evidence_kind: post.evidence,
  };
  const checked = EvidenceItemSchema.safeParse(item);
  if (!checked.success) throw new FatalError("A stored post could not be turned into evidence", { code: "invalid_evidence", cause: checked.error });
  return checked.data;
}
