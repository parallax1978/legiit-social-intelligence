/**
 * Account baselines: what is normal for a creator.
 *
 * A baseline is built from the creator's own recent, comparable posts:
 *   - original posts and quote posts only (replies and reposts behave differently),
 *   - old enough that their numbers have settled,
 *   - inside the look-back window,
 *   - with an observed view count.
 * The post being evaluated is always excluded from its own baseline.
 */
import type { Baseline, BaselineReliability, BaselineSamplePost, Metrics, PostType } from "./types";
import { log10p, mad, median, quantile, sumKnown } from "./stats";

export type BaselineInputPost = {
  platformPostId: string;
  postedAt: Date;
  observedAt: Date;
  postType: PostType;
  metrics: Metrics;
};

export type BaselineOptions = {
  now: Date;
  windowDays: number;
  minAgeHours: number;
  minSample: number;
};

const COMPARABLE: ReadonlySet<PostType> = new Set<PostType>(["original", "quote", "unknown"]);

export function engagementOf(m: Metrics): number | null {
  return sumKnown([m.likes, m.replies, m.reposts, m.quotes, m.bookmarks]);
}

export function reliabilityFor(sampleWithViews: number, minSample: number): BaselineReliability {
  if (sampleWithViews >= minSample) return "reliable";
  if (sampleWithViews >= Math.max(4, Math.ceil(minSample / 2))) return "limited";
  return "insufficient";
}

export function computeBaseline(posts: BaselineInputPost[], opts: BaselineOptions): Baseline {
  const windowStart = opts.now.getTime() - opts.windowDays * 86_400_000;
  const seen = new Set<string>();
  const sample: BaselineSamplePost[] = [];

  for (const p of posts) {
    if (seen.has(p.platformPostId)) continue;
    if (!COMPARABLE.has(p.postType)) continue;
    const posted = p.postedAt.getTime();
    if (!Number.isFinite(posted) || posted < windowStart) continue;
    const ageHours = (p.observedAt.getTime() - posted) / 3_600_000;
    if (ageHours < opts.minAgeHours) continue;
    if (p.metrics.views === null && engagementOf(p.metrics) === null) continue;
    seen.add(p.platformPostId);
    sample.push({
      id: p.platformPostId,
      views: p.metrics.views,
      likes: p.metrics.likes,
      engagement: engagementOf(p.metrics),
      postedAt: p.postedAt.toISOString(),
      postType: p.postType,
    });
  }

  return summarizeSample(sample, { computedAt: opts.now, windowDays: opts.windowDays, minSample: opts.minSample });
}

export function summarizeSample(
  sample: BaselineSamplePost[],
  opts: { computedAt: Date; windowDays: number; minSample: number },
): Baseline {
  const views = sample.map((s) => s.views).filter((v): v is number => typeof v === "number");
  const likes = sample.map((s) => s.likes).filter((v): v is number => typeof v === "number");
  const engagement = sample.map((s) => s.engagement).filter((v): v is number => typeof v === "number");
  const rates = sample
    .filter((s) => typeof s.views === "number" && s.views > 0 && typeof s.engagement === "number")
    .map((s) => (s.engagement as number) / (s.views as number));

  const times = sample.map((s) => Date.parse(s.postedAt)).filter(Number.isFinite);
  let postsPerWeek: number | null = null;
  if (times.length >= 3) {
    const spanDays = Math.max((Math.max(...times) - Math.min(...times)) / 86_400_000, 1);
    postsPerWeek = (times.length / spanDays) * 7;
  }

  return {
    computedAt: opts.computedAt,
    windowDays: opts.windowDays,
    reliability: reliabilityFor(views.length, opts.minSample),
    sampleSize: sample.length,
    medianViews: median(views),
    p25Views: quantile(views, 0.25),
    p75Views: quantile(views, 0.75),
    madLogViews: mad(views.map(log10p)),
    medianLikes: median(likes),
    medianEngagement: median(engagement),
    medianEngagementRate: median(rates),
    postsPerWeek,
    sample,
  };
}

/**
 * The baseline as it applies to one specific post: the same statistics with that
 * post removed from the sample, so a breakout never inflates its own yardstick.
 */
export function baselineExcluding(baseline: Baseline, platformPostId: string, minSample: number): Baseline {
  if (!baseline.sample.some((s) => s.id === platformPostId)) return baseline;
  const rest = baseline.sample.filter((s) => s.id !== platformPostId);
  return summarizeSample(rest, { computedAt: baseline.computedAt, windowDays: baseline.windowDays, minSample });
}
