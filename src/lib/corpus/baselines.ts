import "server-only";
import { FatalError } from "@/lib/errors";
import { computeBaseline, type BaselineInputPost } from "@/lib/intel/baseline";
import type { Policy } from "@/lib/settings/policy";
import { svc, unwrap } from "@/lib/supabase/service";
import { BASELINE_COLUMNS, isUuid, mapBaseline, mapChunks, sampleToJson, uniqueIds, type BaselineRow } from "./mappers";
import { getPostFacts } from "./posts";
import type { StoredBaseline } from "./types";

/**
 * Account baselines: what is normal for a creator, computed from the creator's own stored posts
 * by the intelligence core (`src/lib/intel/baseline.ts`) and kept with the exact sample it was
 * computed from, so the post being judged can later be taken out of its own yardstick.
 */

/** Post types a baseline is built from (replies and reposts behave differently). */
const COMPARABLE_TYPES = ["original", "quote", "unknown"] as const;
const PAGE = 1000;
/** An account's baseline never looks at more stored posts than this (newest first). */
const MAX_POSTS = 3000;

/** The creator's most recently computed baseline, or null when none exists (or the creator is not active). */
export async function getLatestBaseline(creatorId: string): Promise<StoredBaseline | null> {
  if (!isUuid(creatorId)) return null;
  const found = await getLatestBaselines([creatorId]);
  return found.get(creatorId.toLowerCase()) ?? null;
}

/** The most recently computed baseline of each creator. Creators without one are absent from the map. */
export async function getLatestBaselines(creatorIds: readonly string[]): Promise<Map<string, StoredBaseline>> {
  const out = new Map<string, StoredBaseline>();
  const wanted = uniqueIds(creatorIds);
  if (wanted.length === 0) return out;
  const db = svc();
  // One request per 50 creators: each creator comes back with only its newest baseline.
  const rows = await mapChunks(wanted, 50, async (part): Promise<{ id: string; creator_baselines: BaselineRow[] }[]> =>
    unwrap(
      await db
        .from("creators")
        .select(`id, creator_baselines(${BASELINE_COLUMNS})`)
        .in("id", part)
        .eq("status", "active")
        .order("computed_at", { referencedTable: "creator_baselines", ascending: false })
        .limit(1, { referencedTable: "creator_baselines" }),
      "load creator baselines",
    ) ?? [],
  );
  for (const row of rows) {
    const latest = (row.creator_baselines ?? [])[0];
    if (latest) out.set(row.id, mapBaseline(latest));
  }
  return out;
}

/** True when the stored baseline is recent enough to judge posts against without profiling the creator again. */
export function isBaselineFresh(stored: StoredBaseline | null | undefined, policy: Policy, now: Date): boolean {
  if (!stored) return false;
  const ageMs = now.getTime() - stored.baseline.computedAt.getTime();
  return Number.isFinite(ageMs) && ageMs <= policy.cache.baselineFreshDays * 86_400_000;
}

/**
 * Recompute a creator's baseline from every comparable post the library holds inside the
 * baseline window, store it and make it the creator's current baseline.
 *
 * Nothing is fetched from X here: call it after the creator's timeline has been ingested.
 * A baseline is always stored, even when too few posts qualify — its reliability then says
 * "insufficient", which the qualification engine respects.
 */
export async function recomputeBaseline(creatorId: string, opts: { policy: Policy; now: Date; providerCallId?: string | null }): Promise<StoredBaseline> {
  if (!isUuid(creatorId)) throw new FatalError("Cannot compute a baseline for an invalid creator id", { code: "invalid_creator" });
  const { policy, now } = opts;
  const rules = policy.qualification;
  const db = svc();

  const creators = unwrap(await db.from("creators").select("id").eq("id", creatorId).eq("status", "active").limit(1), "load creator") ?? [];
  if (creators.length === 0) throw new FatalError("Creator not found", { code: "creator_not_found" });

  // Every comparable post of the creator published inside the window.
  const since = new Date(now.getTime() - rules.baselineWindowDays * 86_400_000).toISOString();
  const postIds: string[] = [];
  while (postIds.length < MAX_POSTS) {
    const rows =
      unwrap(
        await db
          .from("posts")
          .select("id")
          .eq("creator_id", creatorId)
          .eq("status", "active")
          .in("post_type", [...COMPARABLE_TYPES])
          .gte("posted_at", since)
          .lte("posted_at", now.toISOString())
          .not("metrics_observed_at", "is", null)
          .order("posted_at", { ascending: false })
          .order("id", { ascending: true })
          .range(postIds.length, postIds.length + PAGE - 1),
        "load creator posts for baseline",
      ) ?? [];
    for (const row of rows) postIds.push(row.id);
    if (rows.length < PAGE) break;
  }

  // The same facts the qualification engine sees: current numbers with the time they were observed.
  const facts = await getPostFacts(postIds);
  const inputs: BaselineInputPost[] = [];
  for (const { facts: f } of facts.values()) {
    if (!f.observedAt) continue;
    inputs.push({ platformPostId: f.platformPostId, postedAt: f.postedAt, observedAt: f.observedAt, postType: f.postType, metrics: f.metrics });
  }

  const baseline = computeBaseline(inputs, {
    now,
    windowDays: rules.baselineWindowDays,
    minAgeHours: rules.baselineMinAgeHours,
    minSample: rules.baselineMinSample,
  });

  const inserted = unwrap(
    await db
      .from("creator_baselines")
      .insert({
        creator_id: creatorId,
        computed_at: baseline.computedAt.toISOString(),
        window_days: baseline.windowDays,
        sample_size: baseline.sampleSize,
        reliability: baseline.reliability,
        median_views: baseline.medianViews,
        p25_views: baseline.p25Views,
        p75_views: baseline.p75Views,
        mad_log_views: baseline.madLogViews,
        median_likes: baseline.medianLikes,
        median_engagement: baseline.medianEngagement,
        median_engagement_rate: baseline.medianEngagementRate,
        posts_per_week: baseline.postsPerWeek,
        sample_post_ids: baseline.sample.map((s) => s.id),
        sample: sampleToJson(baseline.sample),
        method: {
          source: "stored_posts",
          post_types: [...COMPARABLE_TYPES],
          min_age_hours: rules.baselineMinAgeHours,
          min_sample: rules.baselineMinSample,
          window_days: rules.baselineWindowDays,
          posts_considered: inputs.length,
        },
        provider_call_id: isUuid(opts.providerCallId) ? opts.providerCallId : null,
      })
      .select(BASELINE_COLUMNS)
      .single(),
    "store creator baseline",
  );
  if (!inserted) throw new FatalError("The baseline could not be stored", { code: "baseline_not_stored" });
  const stored = mapBaseline(inserted);

  // The creator's current baseline is the most recently computed one (normally the one just stored).
  const latest = (await getLatestBaselines([creatorId])).get(creatorId.toLowerCase()) ?? stored;
  unwrap(
    await db.from("creators").update({ latest_baseline_id: latest.id, baseline_checked_at: latest.baseline.computedAt.toISOString() }).eq("id", creatorId),
    "update creator baseline pointer",
  );
  return stored;
}
