/**
 * Live discovery check.
 *
 * Runs the discovery pipeline against the real provider for one or more questions and writes a plain
 * report of what came back: how relevant it was, how many posts arrived with numbers, which creators
 * were compared with their own history, how every post was classified, and what it all cost.
 *
 * It uses the application's own provider operations (src/lib/xai) and its own measurement code
 * (src/lib/intel), so the result shows what the product itself would conclude. Nothing is written to
 * a database: the provider ledger is kept in memory for the duration of the run.
 *
 * Usage (a development tool, never part of the deployed application):
 *
 *   NODE_USE_ENV_PROXY=1 XAI_API_KEY=... npx tsx --conditions=react-server scripts/live/discovery.ts \
 *     --niche seo,ai --depth standard --out docs/validation
 *
 *   INTEL_FAKE_PROVIDER=1 npx tsx --conditions=react-server scripts/live/discovery.ts --niche seo
 *     (offline rehearsal with the built-in demo provider: proves the plumbing, costs nothing)
 *
 * Options: --niche a,b | --question "..." | --depth quick|standard|deep | --window <days>
 *          --out <dir> | --json <dir> | --no-refine
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { computeBaseline } from "@/lib/intel/baseline";
import { assessPost, isProvenExample } from "@/lib/intel/qualify";
import { compactNumber, quantile } from "@/lib/intel/stats";
import type { Assessment, Baseline, Classification, Cohort, Metrics, Observation, PostFacts } from "@/lib/intel/types";
import { CLASSIFICATION_LABEL } from "@/lib/intel/types";
import { validateCandidates, type ValidatedPost } from "@/lib/intel/validate";
import type { Angle, Brief } from "@/lib/research/types";
import { DEFAULT_POLICY, depthFor, type DepthName } from "@/lib/settings/policy";
import {
  fetchPosts,
  fetchProfile,
  fetchTimeline,
  judgeRelevance,
  planRefinement,
  planResearch,
  searchPosts,
  setLedgerWriter,
  type AngleMemory,
  type CallContext,
  type LedgerRow,
  type OpResult,
  type SearchOutcome,
} from "@/lib/xai";

/* ------------------------------------------------------------------------------------------------
 * Questions
 * ---------------------------------------------------------------------------------------------- */

const NICHES: Record<string, string> = {
  seo: "What SEO content is performing best on X right now, and what can I learn from it?",
  ai: "Which posts about AI tools and AI agents are taking off on X at the moment?",
  entrepreneurship: "What is working on X for founders and solo entrepreneurs who build in public?",
  fitness: "What fitness and strength training content is getting the most traction on X right now?",
  gaming: "What gaming content is breaking out on X right now?",
};

/* ------------------------------------------------------------------------------------------------
 * Arguments
 * ---------------------------------------------------------------------------------------------- */

function arg(name: string): string | null {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return null;
  const value = process.argv[i + 1];
  return value === undefined || value.startsWith("--") ? "" : value;
}
const flag = (name: string) => process.argv.includes(`--${name}`);

const depthName = ((): DepthName => {
  const d = arg("depth");
  return d === "quick" || d === "deep" ? d : "standard";
})();
const windowDays = Math.min(90, Math.max(1, Number(arg("window") ?? 14) || 14));
const outDir = arg("out") || "docs/validation";
const jsonDir = arg("json") || null;
const refine = !flag("no-refine");

/** The offline demo provider re-reads a post with placeholder text, so text is only compared on live runs. */
const DEMO = process.env.INTEL_FAKE_PROVIDER === "1";

const policy = DEFAULT_POLICY;
const depth = depthFor(policy, depthName);
const rules = policy.qualification;
const ctx: CallContext = { origin: "admin" };

/* ------------------------------------------------------------------------------------------------
 * In-memory ledger (measured cost of every request)
 * ---------------------------------------------------------------------------------------------- */

const ledger: LedgerRow[] = [];
setLedgerWriter({
  insert: async (row) => {
    ledger.push(row);
  },
  updateOutcome: async () => {},
});

/* ------------------------------------------------------------------------------------------------
 * Run state
 * ---------------------------------------------------------------------------------------------- */

type Source = "search" | "thread" | "timeline";
type Sighting = { source: Source; observedAt: Date; metrics: Metrics; followers: number | null };
type Entry = {
  post: ValidatedPost;
  sightings: Sighting[];
  angles: Set<string>;
  relevance: number | null;
  relevanceReason: string | null;
  offTopicKind: string | null;
  assessment: Assessment | null;
  /** Outcome of the confirming re-read by id: null = not re-read. */
  confirmed: "yes" | "mismatch" | "not_returned" | null;
};
type AngleStat = {
  key: string;
  round: number;
  purpose: string;
  intent: Angle["intent"];
  queries: string[];
  ran: string[];
  status: "done" | "failed";
  error: string | null;
  usable: boolean;
  unusableReason: string | null;
  returned: number;
  accepted: number;
  rejected: Record<string, number>;
  withViews: number;
  withFollowers: number;
  postIds: string[];
  costUsd: number;
  seconds: number;
  notes: string;
  leads: SearchOutcome["leads"];
};
type BaselineStat = {
  handle: string;
  status: "done" | "failed";
  error: string | null;
  returned: number;
  accepted: number;
  withViews: number;
  followers: number | null;
  reliability: string;
  sample: number;
  medianViews: number | null;
  costUsd: number;
  seconds: number;
};

const METRIC_KEYS = ["views", "likes", "replies", "reposts", "quotes", "bookmarks"] as const;

function mergeSighting(entry: Entry, sighting: Sighting, post: ValidatedPost): void {
  entry.sightings.push(sighting);
  const merged: Metrics = { ...entry.post.metrics };
  for (const key of METRIC_KEYS) if (sighting.metrics[key] !== null) merged[key] = sighting.metrics[key];
  entry.post = {
    ...entry.post,
    metrics: merged,
    authorFollowers: sighting.followers ?? entry.post.authorFollowers,
    text: entry.post.text.length >= post.text.length ? entry.post.text : post.text,
    postType: entry.post.postType === "unknown" ? post.postType : entry.post.postType,
    mediaType: entry.post.mediaType === "unknown" ? post.mediaType : entry.post.mediaType,
  };
}

function record(entries: Map<string, Entry>, post: ValidatedPost, source: Source, observedAt: Date, angle: string | null): Entry {
  const sighting: Sighting = { source, observedAt, metrics: post.metrics, followers: post.authorFollowers };
  let entry = entries.get(post.platformPostId);
  if (!entry) {
    entry = { post, sightings: [sighting], angles: new Set(), relevance: null, relevanceReason: null, offTopicKind: null, assessment: null, confirmed: null };
    entries.set(post.platformPostId, entry);
  } else {
    mergeSighting(entry, sighting, post);
  }
  if (angle) entry.angles.add(angle);
  return entry;
}

function toFacts(entry: Entry): PostFacts {
  const withNumbers = entry.sightings.filter((s) => METRIC_KEYS.some((k) => s.metrics[k] !== null));
  const latest = withNumbers.length > 0 ? withNumbers.reduce((a, b) => (a.observedAt >= b.observedAt ? a : b)) : null;
  const observations: Observation[] = withNumbers
    .filter((s) => s !== latest)
    .map((s) => ({ ...s.metrics, observedAt: s.observedAt, authorFollowers: s.followers }));
  return {
    platformPostId: entry.post.platformPostId,
    postedAt: entry.post.postedAt,
    observedAt: latest?.observedAt ?? null,
    metrics: entry.post.metrics,
    postType: entry.post.postType,
    mediaType: entry.post.mediaType,
    authorFollowers: entry.post.authorFollowers,
    observations,
  };
}

async function pool<T, R>(items: readonly T[], size: number, work: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await work(items[i] as T, i);
      }
    }),
  );
  return results;
}

function describeError(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`.slice(0, 300);
  return String(error).slice(0, 300);
}

/** Problems that will fail the same way on every further request: stop instead of paying to repeat them. */
function isFatal(error: unknown): boolean {
  const kind = (error as { kind?: unknown } | null)?.kind;
  return kind === "auth" || kind === "billing";
}

/** Dropped connections and overload are worth a second and third try; anything else is not. */
async function withRetry<T>(label: string, work: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      const retryable = (error as { retryable?: unknown } | null)?.retryable === true;
      if (!retryable || attempt >= 3) throw error;
      console.log(`${label}: ${describeError(error)} — trying again (${attempt + 1}/3)`);
      await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
    }
  }
}

const addDays = (isoDay: string, days: number) => new Date(Date.parse(`${isoDay}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/* ------------------------------------------------------------------------------------------------
 * One question, start to finish
 * ---------------------------------------------------------------------------------------------- */

type RunResult = {
  niche: string;
  question: string;
  startedAt: Date;
  seconds: number;
  brief: Brief | null;
  angles: AngleStat[];
  entries: Entry[];
  baselines: BaselineStat[];
  fill: { attempted: number; returned: number; gainedViews: number; costUsd: number };
  confirm: { attempted: number; confirmed: number; mismatched: number; notReturned: number; costUsd: number };
  profiles: { attempted: number; found: number; costUsd: number };
  coverage: { onTopic: number; viewsBeforeFill: number; viewsAfterFill: number; followersKnown: number };
  cohort: Cohort | null;
  refinement: { diagnosis: string; stop: boolean; angles: number } | null;
  ledger: LedgerRow[];
  fatal: string | null;
};

async function runQuestion(niche: string, question: string): Promise<RunResult> {
  const startedAt = new Date();
  const today = startedAt.toISOString().slice(0, 10);
  const ledgerStart = ledger.length;
  const entries = new Map<string, Entry>();
  const angleStats: AngleStat[] = [];
  const baselineStats: BaselineStat[] = [];
  const baselines = new Map<string, Baseline>();
  const result: RunResult = {
    niche,
    question,
    startedAt,
    seconds: 0,
    brief: null,
    angles: angleStats,
    entries: [],
    baselines: baselineStats,
    fill: { attempted: 0, returned: 0, gainedViews: 0, costUsd: 0 },
    confirm: { attempted: 0, confirmed: 0, mismatched: 0, notReturned: 0, costUsd: 0 },
    profiles: { attempted: 0, found: 0, costUsd: 0 },
    coverage: { onTopic: 0, viewsBeforeFill: 0, viewsAfterFill: 0, followersKnown: 0 },
    cohort: null,
    refinement: null,
    ledger: [],
    fatal: null,
  };
  const finish = () => {
    result.entries = [...entries.values()];
    result.ledger = ledger.slice(ledgerStart);
    result.seconds = Math.round((Date.now() - startedAt.getTime()) / 1000);
    return result;
  };
  const log = (line: string) => console.log(`[${niche}] ${line}`);

  /* 1. Understand the question ----------------------------------------------------------------- */
  let brief: Brief;
  let angles: Angle[];
  try {
    const plan = await withRetry("plan", () => planResearch(ctx, {
      model: policy.models.planner,
      today,
      question,
      defaultWindowDays: windowDays,
      maxAngles: depth.firstRoundAngles,
      focus: null,
      previous: null,
      postUrl: null,
      mission: null,
    }));
    brief = plan.data.brief;
    angles = plan.data.angles.slice(0, depth.firstRoundAngles);
    result.brief = brief;
    log(`plan: "${brief.topic.name}", ${angles.length} angles, $${plan.costUsd.toFixed(4)}`);
  } catch (error) {
    result.fatal = `Planning failed: ${describeError(error)}`;
    return finish();
  }

  // A post whose confirming re-read disagreed about its author or text is out, whatever its numbers.
  const onTopic = () => [...entries.values()].filter((e) => (e.relevance ?? 0) >= policy.sources.minRelevance && e.confirmed !== "mismatch");

  /* 2. Search ---------------------------------------------------------------------------------- */
  async function searchRound(round: number, list: Angle[]): Promise<void> {
    await pool(list, 3, async (angle) => {
      const stat: AngleStat = {
        key: angle.key,
        round,
        purpose: angle.purpose,
        intent: angle.intent,
        queries: angle.queries,
        ran: [],
        status: "done",
        error: null,
        usable: false,
        unusableReason: null,
        returned: 0,
        accepted: 0,
        rejected: {},
        withViews: 0,
        withFollowers: 0,
        postIds: [],
        costUsd: 0,
        seconds: 0,
        notes: "",
        leads: { next_queries: [], related_topics: [], creators: [] },
      };
      angleStats.push(stat);
      const fromDate = angle.from_date ?? addDays(today, -brief.window_days);
      const toDate = angle.to_date ?? today;
      try {
        const res = await withRetry(`search ${angle.key}`, () =>
          searchPosts(ctx, {
            model: policy.models.search,
            today,
            brief,
            angle,
            fromDate,
            toDate,
            maxTurns: depth.maxTurnsPerSearch,
            maxPosts: depth.postsPerSearch,
          }),
        );
        const out = res.data;
        stat.costUsd = res.costUsd;
        stat.seconds = Math.round(res.durationMs / 1000);
        stat.usable = out.usable;
        stat.unusableReason = out.unusableReason;
        stat.returned = out.candidates.length;
        stat.ran = out.toolCalls.map((t) => t.arguments.slice(0, 200));
        stat.notes = out.notes.slice(0, 400);
        stat.leads = out.leads;
        if (out.usable) {
          const checked = validateCandidates(out.candidates, {
            citations: out.citations,
            requireCitations: policy.sources.requireCitations,
            now: new Date(),
            notBefore: new Date(Date.parse(`${fromDate}T00:00:00Z`) - 86_400_000),
          });
          stat.accepted = checked.accepted.length;
          for (const r of checked.rejected) stat.rejected[r.reason] = (stat.rejected[r.reason] ?? 0) + 1;
          for (const post of checked.accepted) {
            record(entries, post, "search", out.observedAt, angle.key);
            stat.postIds.push(post.platformPostId);
            if (post.metrics.views !== null) stat.withViews++;
            if (post.authorFollowers !== null) stat.withFollowers++;
          }
        }
        log(`search ${angle.key}: ${stat.returned} returned, ${stat.accepted} kept, ${stat.withViews} with views, $${stat.costUsd.toFixed(4)}, ${stat.seconds}s`);
      } catch (error) {
        stat.status = "failed";
        stat.error = describeError(error);
        log(`search ${angle.key} failed: ${stat.error}`);
        if (isFatal(error)) throw error;
      }
    });
  }

  /* 3. Relevance (text only) -------------------------------------------------------------------- */
  async function judge(): Promise<void> {
    const pending = [...entries.values()].filter((e) => e.relevance === null);
    for (let i = 0; i < pending.length; i += 20) {
      const batch = pending.slice(i, i + 20);
      // Relevance decides everything after it: a batch that cannot be judged stops the run.
      const res = await withRetry("relevance", () =>
        judgeRelevance(ctx, {
          model: policy.models.relevance,
          objective: brief.objective,
          topic: brief.topic,
          relevance: brief.relevance,
          posts: batch.map((e, n) => ({ alias: `P${n + 1}`, text: e.post.text.slice(0, 1500) })),
        }),
      );
      const byAlias = new Map(res.data.judgements.map((j) => [j.alias, j]));
      batch.forEach((e, n) => {
        const j = byAlias.get(`P${n + 1}`);
        if (!j) return;
        e.relevance = j.relevance;
        e.relevanceReason = j.reason;
        e.offTopicKind = j.off_topic_kind;
      });
    }
  }

  /* 4. Missing numbers: read on-topic posts again one request per small batch -------------------- */
  let fillBudget = depth.metricChecks;
  const filled = new Set<string>();
  async function fillNumbers(): Promise<void> {
    const need = onTopic()
      .filter((e) => e.post.metrics.views === null && !filled.has(e.post.platformPostId))
      .sort((a, b) => (b.post.metrics.likes ?? -1) - (a.post.metrics.likes ?? -1))
      .slice(0, Math.max(0, fillBudget));
    if (need.length === 0) return;
    fillBudget -= need.length;
    const batches: Entry[][] = [];
    for (let i = 0; i < need.length; i += 4) batches.push(need.slice(i, i + 4));
    await pool(batches, 3, async (batch) => {
      batch.forEach((e) => filled.add(e.post.platformPostId));
      result.fill.attempted += batch.length;
      try {
        const res = await withRetry("re-read", () =>
          fetchPosts(ctx, {
            model: policy.models.search,
            today,
            posts: batch.map((e) => ({ id: e.post.platformPostId, url: e.post.url, handle: e.post.handle })),
            maxTurns: 3,
          }),
        );
        result.fill.costUsd += res.costUsd;
        if (!res.data.usable) return;
        const checked = validateCandidates(res.data.candidates, { citations: res.data.citations, requireCitations: false, now: new Date() });
        for (const post of checked.accepted) {
          const entry = entries.get(post.platformPostId);
          if (!entry) continue;
          result.fill.returned++;
          const before = entry.post.metrics.views;
          mergeSighting(entry, { source: "thread", observedAt: res.data.observedAt, metrics: post.metrics, followers: post.authorFollowers }, post);
          if (before === null && entry.post.metrics.views !== null) result.fill.gainedViews++;
        }
      } catch (error) {
        log(`re-read failed: ${describeError(error)}`);
        if (isFatal(error)) throw error;
      }
    });
    log(`missing numbers: ${result.fill.attempted} re-read, ${result.fill.gainedViews} gained views, $${result.fill.costUsd.toFixed(4)}`);
  }

  /* 5. Classification --------------------------------------------------------------------------- */
  function cohortNow(): Cohort | null {
    const views = onTopic()
      .map((e) => e.post.metrics.views)
      .filter((v): v is number => v !== null);
    if (views.length < 4) return null;
    const q = (p: number) => quantile(views, p) ?? 0;
    return { n: views.length, views: { p25: q(0.25), p50: q(0.5), p75: q(0.75), p90: q(0.9) } };
  }
  function assessAll(): void {
    const cohort = cohortNow();
    result.cohort = cohort;
    const now = new Date();
    for (const e of onTopic()) {
      e.assessment = assessPost(toFacts(e), { baseline: baselines.get(e.post.handle.toLowerCase()) ?? null, cohort, rules, now });
    }
  }

  /* 6. Compare candidates with their creators' own recent posts ---------------------------------- */
  let baselineBudget = depth.baselineChecks;
  async function verifyCreators(): Promise<void> {
    const candidates = onTopic()
      .filter((e) => e.assessment && !baselines.has(e.post.handle.toLowerCase()))
      .filter((e) => e.assessment!.flags.needsBaseline || e.assessment!.classification === "high_performer" || e.assessment!.classification === "emerging")
      .sort((a, b) => b.assessment!.score - a.assessment!.score);
    const isSmall = (e: Entry) => e.post.authorFollowers === null || e.post.authorFollowers < rules.smallAccountFollowers;
    const chosen: string[] = [];
    const take = (list: Entry[], max: number) => {
      for (const e of list) {
        const h = e.post.handle.toLowerCase();
        if (chosen.length >= max) break;
        if (!chosen.includes(h)) chosen.push(h);
      }
    };
    // A third of the checks is reserved for smaller (or unknown-size) accounts.
    take(candidates.filter(isSmall), Math.ceil(baselineBudget / 3));
    take(candidates, baselineBudget);
    if (chosen.length === 0) return;
    baselineBudget -= chosen.length;

    await pool(chosen, 3, async (handle) => {
      const stat: BaselineStat = {
        handle,
        status: "done",
        error: null,
        returned: 0,
        accepted: 0,
        withViews: 0,
        followers: null,
        reliability: "insufficient",
        sample: 0,
        medianViews: null,
        costUsd: 0,
        seconds: 0,
      };
      baselineStats.push(stat);
      try {
        const res = await withRetry(`history @${handle}`, () => fetchTimeline(ctx, { model: policy.models.search, today, handle, sinceDays: rules.baselineWindowDays, maxPosts: 20, maxTurns: 5 }));
        stat.costUsd = res.costUsd;
        stat.seconds = Math.round(res.durationMs / 1000);
        stat.returned = res.data.candidates.length;
        if (!res.data.usable) {
          stat.status = "failed";
          stat.error = `unusable: ${res.data.unusableReason}`;
          return;
        }
        const checked = validateCandidates(res.data.candidates, { citations: res.data.citations, requireCitations: false, now: new Date() });
        const own = checked.accepted.filter((p) => p.handle.toLowerCase() === handle);
        stat.accepted = own.length;
        stat.withViews = own.filter((p) => p.metrics.views !== null).length;
        const profile = res.data.profile;
        const sameAccount = typeof profile?.handle === "string" && profile.handle.replace(/^@/, "").toLowerCase() === handle;
        const profileFollowers = sameAccount && typeof profile?.followers === "number" ? profile.followers : null;
        const followers = profileFollowers ?? own.find((p) => p.authorFollowers !== null)?.authorFollowers ?? null;
        stat.followers = followers;
        // Everything we know of this creator: the timeline plus anything the searches returned.
        const known = new Map<string, { post: ValidatedPost; observedAt: Date }>();
        for (const p of own) known.set(p.platformPostId, { post: p, observedAt: res.data.observedAt });
        for (const e of entries.values()) {
          if (e.post.handle.toLowerCase() !== handle) continue;
          if (followers !== null) e.post = { ...e.post, authorFollowers: followers };
          const seen = known.get(e.post.platformPostId);
          if (seen) mergeSighting(e, { source: "timeline", observedAt: res.data.observedAt, metrics: seen.post.metrics, followers }, seen.post);
          else known.set(e.post.platformPostId, { post: e.post, observedAt: e.sightings[e.sightings.length - 1]!.observedAt });
        }
        const baseline = computeBaseline(
          [...known.values()].map(({ post, observedAt }) => ({
            platformPostId: post.platformPostId,
            postedAt: post.postedAt,
            observedAt,
            postType: post.postType,
            metrics: post.metrics,
          })),
          { now: new Date(), windowDays: rules.baselineWindowDays, minAgeHours: rules.baselineMinAgeHours, minSample: rules.baselineMinSample },
        );
        baselines.set(handle, baseline);
        stat.reliability = baseline.reliability;
        stat.sample = baseline.sampleSize;
        stat.medianViews = baseline.medianViews;
        log(`history @${handle}: ${stat.accepted} posts, ${stat.withViews} with views, ${baseline.reliability} (median ${baseline.medianViews ?? "?"}), $${stat.costUsd.toFixed(4)}`);
      } catch (error) {
        stat.status = "failed";
        stat.error = describeError(error);
        log(`history @${handle} failed: ${stat.error}`);
        if (isFatal(error)) throw error;
      }
    });
  }

  const featured = () =>
    onTopic()
      .filter((e) => e.assessment && (isProvenExample(e.assessment) || e.assessment.classification === "emerging"))
      .sort((a, b) => b.assessment!.score - a.assessment!.score);

  /* 7. Follower counts for the creators of featured posts (posts do not carry them) ---------------- */
  async function lookUpFollowers(): Promise<void> {
    const handles = [...new Set(featured().filter((e) => e.post.authorFollowers === null).map((e) => e.post.handle.toLowerCase()))].slice(0, 12);
    await pool(handles, 4, async (handle) => {
      result.profiles.attempted++;
      try {
        const res = await withRetry(`profile @${handle}`, () => fetchProfile(ctx, { model: policy.models.search, today, handle }));
        result.profiles.costUsd += res.costUsd;
        const profile = res.data.profile;
        const same = typeof profile?.handle === "string" && profile.handle.replace(/^@/, "").toLowerCase() === handle;
        const followers = same && typeof profile?.followers === "number" ? profile.followers : null;
        if (followers === null) return;
        result.profiles.found++;
        for (const e of entries.values()) if (e.post.handle.toLowerCase() === handle) e.post = { ...e.post, authorFollowers: followers };
      } catch (error) {
        log(`profile @${handle} failed: ${describeError(error)}`);
        if (isFatal(error)) throw error;
      }
    });
    if (handles.length) log(`followers: ${result.profiles.found}/${result.profiles.attempted} creators, $${result.profiles.costUsd.toFixed(4)}`);
  }

  /* 8. Confirming re-read: featured posts are read once more by id; author and text must agree ------ */
  const sameText = (a: string, b: string) => {
    const norm = (t: string) => t.toLowerCase().replace(/https?:\/\/\S+/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim().slice(0, 60);
    const x = norm(a);
    const y = norm(b);
    return x.length > 0 && y.length > 0 && (x.startsWith(y.slice(0, 40)) || y.startsWith(x.slice(0, 40)));
  };
  /**
   * The same post read twice shows nearly the same numbers. This matters because text alone cannot
   * decide: a post that carries an X article comes back from search with its short text and from a
   * thread fetch with the article's text.
   */
  const sameNumbers = (a: Metrics, b: Metrics) => {
    if (a.likes === null || b.likes === null) return false;
    const likesClose = Math.abs(a.likes - b.likes) <= Math.max(5, 0.1 * Math.max(a.likes, b.likes));
    const viewsClose = a.views === null || b.views === null || Math.abs(a.views - b.views) <= Math.max(200, 0.15 * Math.max(a.views, b.views));
    return likesClose && viewsClose;
  };
  async function confirmFeatured(): Promise<void> {
    const list = featured().filter((e) => e.confirmed === null).slice(0, 8);
    const batches: Entry[][] = [];
    for (let i = 0; i < list.length; i += 4) batches.push(list.slice(i, i + 4));
    await pool(batches, 3, async (batch) => {
      result.confirm.attempted += batch.length;
      try {
        // No handle is passed: the post is fetched by id alone, so a wrong author cannot be echoed back.
        const res = await withRetry("confirm", () =>
          fetchPosts(ctx, { model: policy.models.search, today, posts: batch.map((e) => ({ id: e.post.platformPostId, url: e.post.url, handle: null })), maxTurns: 3 }),
        );
        result.confirm.costUsd += res.costUsd;
        const seen = new Map<string, ValidatedPost>();
        if (res.data.usable) {
          const checked = validateCandidates(res.data.candidates, { citations: res.data.citations, requireCitations: false, now: new Date() });
          for (const post of checked.accepted) seen.set(post.platformPostId, post);
        }
        for (const e of batch) {
          const again = seen.get(e.post.platformPostId);
          if (!again) {
            e.confirmed = "not_returned";
            result.confirm.notReturned++;
          } else if (again.handle.toLowerCase() !== e.post.handle.toLowerCase() || (!DEMO && !sameText(again.text, e.post.text) && !sameNumbers(again.metrics, e.post.metrics))) {
            e.confirmed = "mismatch";
            result.confirm.mismatched++;
            log(`confirm: ${e.post.url} came back as @${again.handle} with different content and was removed`);
          } else {
            e.confirmed = "yes";
            result.confirm.confirmed++;
            mergeSighting(e, { source: "thread", observedAt: res.data.observedAt, metrics: again.metrics, followers: again.authorFollowers }, again);
          }
        }
      } catch (error) {
        for (const e of batch) {
          if (e.confirmed === null) {
            e.confirmed = "not_returned";
            result.confirm.notReturned++;
          }
        }
        log(`confirm failed: ${describeError(error)}`);
        if (isFatal(error)) throw error;
      }
    });
    log(`confirm: ${result.confirm.confirmed} confirmed, ${result.confirm.mismatched} removed, ${result.confirm.notReturned} not returned, $${result.confirm.costUsd.toFixed(4)}`);
  }

  const provenNow = () => onTopic().filter((e) => e.assessment && isProvenExample(e.assessment));
  const creatorsOf = (list: Entry[]) => new Set(list.map((e) => e.post.handle.toLowerCase())).size;

  try {
    await searchRound(1, angles);
    await judge();
    result.coverage.viewsBeforeFill = onTopic().filter((e) => e.post.metrics.views !== null).length;
    await fillNumbers();
    assessAll();
    await verifyCreators();
    assessAll();

    /* 9. One refinement round when the evidence is thin ------------------------------------------ */
    const enough = () => provenNow().length >= policy.sources.targetExamples && creatorsOf(provenNow()) >= policy.sources.targetIndependentCreators;
    if (refine && depth.maxRounds > 1 && !enough()) {
      const memory: AngleMemory[] = angleStats.map((s) => {
        const mine = s.postIds.map((id) => entries.get(id)).filter((e): e is Entry => e !== undefined);
        const relevant = mine.filter((e) => (e.relevance ?? 0) >= policy.sources.minRelevance);
        const reasons = new Map<string, number>();
        for (const e of mine) if (e.offTopicKind && (e.relevance ?? 0) < policy.sources.minRelevance) reasons.set(e.offTopicKind, (reasons.get(e.offTopicKind) ?? 0) + 1);
        const handles = new Map<string, number>();
        for (const e of mine) handles.set(e.post.handle, (handles.get(e.post.handle) ?? 0) + 1);
        return {
          key: s.key,
          round: s.round,
          purpose: s.purpose,
          intent: s.intent,
          queries: s.queries,
          status: s.status,
          found: s.accepted,
          onTopic: relevant.length,
          proven: relevant.filter((e) => e.assessment && isProvenExample(e.assessment)).length,
          emerging: relevant.filter((e) => e.assessment?.classification === "emerging").length,
          offTopicReasons: [...reasons.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k]) => k),
          dominantHandles: [...handles.entries()].filter(([, n]) => n >= 3).map(([h]) => h),
          leads: s.leads,
          notes: s.notes,
        };
      });
      const proven = provenNow();
      const gaps: string[] = [];
      if (proven.length < policy.sources.targetExamples) gaps.push(`Only ${proven.length} proven examples so far; the report should rest on about ${policy.sources.targetExamples}.`);
      if (creatorsOf(proven) < policy.sources.targetIndependentCreators) gaps.push(`Proven examples come from only ${creatorsOf(proven)} creators; at least ${policy.sources.targetIndependentCreators} are wanted.`);
      const relevant = onTopic();
      try {
        const next = await withRetry("refine", () => planRefinement(ctx, {
          model: policy.models.planner,
          today,
          brief,
          maxAngles: depth.refinementAngles,
          memory,
          gaps,
          tally: {
            relevant: relevant.length,
            proven: proven.length,
            provenCreators: creatorsOf(proven),
            emerging: relevant.filter((e) => e.assessment?.classification === "emerging").length,
            discussions: relevant.filter((e) => e.assessment?.classification === "discussion").length,
          },
          roundsLeft: depth.maxRounds - 1,
        }));
        const more = next.data.angles.slice(0, depth.refinementAngles);
        result.refinement = { diagnosis: next.data.diagnosis, stop: next.data.stop, angles: more.length };
        log(`refine: ${next.data.stop ? "stop" : `${more.length} new angles`} — ${next.data.diagnosis.slice(0, 160)}`);
        if (!next.data.stop && more.length > 0) {
          await searchRound(2, more);
          await judge();
          await fillNumbers();
          assessAll();
          await verifyCreators();
          assessAll();
        }
      } catch (error) {
        log(`refinement failed: ${describeError(error)}`);
        if (isFatal(error)) throw error;
      }
    }
    await lookUpFollowers();
    await confirmFeatured();
    assessAll();
  } catch (error) {
    result.fatal = describeError(error);
  }

  const relevant = onTopic();
  result.coverage.onTopic = relevant.length;
  result.coverage.viewsAfterFill = relevant.filter((e) => e.post.metrics.views !== null).length;
  result.coverage.followersKnown = relevant.filter((e) => e.post.authorFollowers !== null).length;
  return finish();
}

/* ------------------------------------------------------------------------------------------------
 * Report
 * ---------------------------------------------------------------------------------------------- */

const n = (v: number | null | undefined) => (v === null || v === undefined ? "–" : compactNumber(v));
const usd = (v: number) => `$${v.toFixed(v < 1 ? 3 : 2)}`;
const pct = (a: number, b: number) => (b === 0 ? "–" : `${Math.round((a / b) * 100)}%`);
const cell = (s: string) => s.replace(/\|/g, "/").replace(/\s+/g, " ").trim();

const CLASS_ORDER: Classification[] = ["verified_outlier", "high_performer", "emerging", "discussion", "unqualified"];

function costTable(rows: LedgerRow[]): string[] {
  const byOp = new Map<string, { calls: number; failed: number; cost: number; reported: number; searches: number; posts: number; ms: number; input: number; output: number }>();
  for (const r of rows) {
    const o = byOp.get(r.operation) ?? { calls: 0, failed: 0, cost: 0, reported: 0, searches: 0, posts: 0, ms: 0, input: 0, output: 0 };
    o.calls++;
    if (r.status !== "ok") o.failed++;
    o.cost += r.cost_usd ?? 0;
    if (r.cost_source === "provider_reported") o.reported++;
    o.searches += r.search_calls ?? 0;
    o.posts += r.posts_fetched ?? 0;
    o.ms += r.duration_ms;
    o.input += r.input_tokens ?? 0;
    o.output += r.output_tokens ?? 0;
    byOp.set(r.operation, o);
  }
  const lines = ["| Step | Requests | Failed | Cost | Cost reported by xAI | X searches | Posts read | Avg seconds | Tokens in / out |", "|---|---|---|---|---|---|---|---|---|"];
  let total = 0;
  for (const [op, o] of byOp) {
    total += o.cost;
    lines.push(`| ${op} | ${o.calls} | ${o.failed} | ${usd(o.cost)} | ${o.reported}/${o.calls} | ${o.searches} | ${o.posts} | ${Math.round(o.ms / o.calls / 1000)} | ${n(o.input)} / ${n(o.output)} |`);
  }
  lines.push(`| **Total** | ${rows.length} |  | **${usd(total)}** |  |  |  |  |  |`);
  return lines;
}

function postRow(e: Entry, now: Date): string {
  const a = e.assessment!;
  const m = e.post.metrics;
  const ageDays = (now.getTime() - e.post.postedAt.getTime()) / 86_400_000;
  const usual = a.facts.baselineMedianViews === null ? "–" : `${n(a.facts.baselineMedianViews)} (${a.facts.baselineSample}, ${a.facts.baselineReliability})`;
  const ratio = a.facts.outlierRatio === null ? "–" : `${a.facts.outlierRatio.toFixed(1)}x`;
  const mark = e.confirmed === "yes" ? " ✓" : "";
  return `| [@${e.post.handle}](${e.post.url})${mark} | ${n(e.post.authorFollowers)} | ${n(m.views)} | ${n(m.likes)} | ${n(m.reposts)} | ${n(m.replies)} | ${ageDays.toFixed(1)}d | ${usual} | ${ratio} | ${(e.relevance ?? 0).toFixed(2)} | ${cell(e.post.text).slice(0, 110)} |`;
}

function render(r: RunResult): string {
  const now = new Date();
  const L: string[] = [];
  const removed = r.entries.filter((e) => e.confirmed === "mismatch");
  const relevant = r.entries.filter((e) => (e.relevance ?? 0) >= policy.sources.minRelevance && e.confirmed !== "mismatch");
  const offTopic = r.entries.filter((e) => e.relevance !== null && e.relevance < policy.sources.minRelevance);
  const byClass = (c: Classification) => relevant.filter((e) => e.assessment?.classification === c).sort((a, b) => b.assessment!.score - a.assessment!.score);
  const proven = relevant.filter((e) => e.assessment && isProvenExample(e.assessment));
  const provenCreators = new Set(proven.map((e) => e.post.handle.toLowerCase()));
  const smallProven = proven.filter((e) => e.post.authorFollowers !== null && e.post.authorFollowers < rules.smallAccountFollowers);
  const total = r.ledger.reduce((s, x) => s + (x.cost_usd ?? 0), 0);

  L.push(`# Live discovery check: ${r.niche}`, "");
  L.push(`- Question: "${r.question}"`);
  L.push(`- Run: ${r.startedAt.toISOString()} · ${r.seconds} seconds · measured cost ${usd(total)} · depth "${depthName}" · window ${r.brief?.window_days ?? windowDays} days`);
  L.push(`- Models: planning ${policy.models.planner}, searching ${policy.models.search}, relevance ${policy.models.relevance}`);
  if (r.fatal) L.push(`- **Stopped early:** ${r.fatal}`);
  L.push("");

  if (r.brief) {
    L.push("## How the question was understood", "");
    L.push(`- Subject: **${r.brief.topic.name}** — ${r.brief.topic.description}`);
    L.push(`- Counts as on-topic: ${r.brief.relevance.scope}`);
    if (r.brief.relevance.exclude.length) L.push(`- Rejected look-alikes: ${r.brief.relevance.exclude.join("; ")}`);
    L.push("");
  }

  L.push("## Result in short", "");
  L.push(`- Posts retrieved: ${r.entries.length} · on-topic: ${relevant.length} (${pct(relevant.length, r.entries.length)}) · set aside as off-topic: ${offTopic.length}`);
  L.push(`- On-topic posts with a view count: ${r.coverage.viewsAfterFill} of ${relevant.length} (${pct(r.coverage.viewsAfterFill, relevant.length)}); ${r.fill.gainedViews} of them needed a second read to get it`);
  L.push(`- On-topic posts whose author's follower count is known: ${r.coverage.followersKnown} (${pct(r.coverage.followersKnown, relevant.length)})`);
  L.push(`- Classes: ${CLASS_ORDER.map((c) => `${CLASSIFICATION_LABEL[c]} ${byClass(c).length}`).join(" · ")}`);
  L.push(`- Proven examples (breakouts + high performers): ${proven.length} from ${provenCreators.size} creators; ${smallProven.length} from accounts under ${n(rules.smallAccountFollowers)} followers`);
  if (r.cohort) L.push(`- Reach of on-topic posts in this run (views): 25% ${n(r.cohort.views.p25)} · median ${n(r.cohort.views.p50)} · 75% ${n(r.cohort.views.p75)} · 90% ${n(r.cohort.views.p90)} (from ${r.cohort.n} posts)`);
  if (r.refinement) L.push(`- Second round: ${r.refinement.stop ? "the strategist chose to stop" : `${r.refinement.angles} new angles`} — ${cell(r.refinement.diagnosis)}`);
  L.push("");

  L.push("## Automatic checks", "");
  const lowProven = proven.filter((e) => e.post.metrics.views !== null && e.post.metrics.views < rules.minMeaningfulViews);
  const breakoutsWithoutHistory = byClass("verified_outlier").filter((e) => e.assessment!.facts.baselineReliability !== "reliable");
  const checks: [string, boolean][] = [
    [`At least ${policy.sources.targetExamples} proven examples from at least ${policy.sources.targetIndependentCreators} creators`, proven.length >= policy.sources.targetExamples && provenCreators.size >= policy.sources.targetIndependentCreators],
    [`No proven example below ${n(rules.minMeaningfulViews)} views`, lowProven.length === 0],
    ["No proven example without a view count", proven.every((e) => e.post.metrics.views !== null)],
    ["Every breakout rests on a reliable history of the creator's own posts", breakoutsWithoutHistory.length === 0],
    ["At least half of the on-topic posts have a view count", r.coverage.viewsAfterFill * 2 >= relevant.length && relevant.length > 0],
    ["At least one proven or emerging post from a smaller account", relevant.some((e) => e.assessment && (isProvenExample(e.assessment) || e.assessment.classification === "emerging") && e.post.authorFollowers !== null && e.post.authorFollowers < rules.smallAccountFollowers)],
  ];
  for (const [label, ok] of checks) L.push(`- ${ok ? "PASS" : "FAIL"} — ${label}`);
  L.push("");

  for (const c of CLASS_ORDER) {
    const list = byClass(c);
    if (list.length === 0) continue;
    L.push(`## ${CLASSIFICATION_LABEL[c]} (${list.length})`, "", "✓ = confirmed by a second read of the post by its id.", "");
    L.push("| Post | Followers | Views | Likes | Reposts | Replies | Age | Creator's usual views (posts, reliability) | vs usual | Relevance | Text |", "|---|---|---|---|---|---|---|---|---|---|---|");
    for (const e of list.slice(0, c === "discussion" || c === "unqualified" ? 8 : 15)) L.push(postRow(e, now));
    L.push("");
    for (const e of list.slice(0, 5)) L.push(`- @${e.post.handle}: ${e.assessment!.summary} _(${e.assessment!.reasons.slice(0, 4).join(", ")})_`);
    L.push("");
  }

  if (offTopic.length) {
    L.push(`## Set aside as off-topic (${offTopic.length}, first 8)`, "");
    for (const e of offTopic.slice(0, 8)) L.push(`- [@${e.post.handle}](${e.post.url}) (${(e.relevance ?? 0).toFixed(2)}, ${e.offTopicKind ?? "–"}): ${cell(e.post.text).slice(0, 100)} — _${cell(e.relevanceReason ?? "")}_`);
    L.push("");
  }

  L.push("## Searches", "");
  L.push("| Round | Angle | Returned | Kept | With views | With followers | Rejected | Cost | Seconds |", "|---|---|---|---|---|---|---|---|---|");
  for (const s of r.angles) {
    const rejected = Object.entries(s.rejected).map(([k, v]) => `${k} ${v}`).join(", ") || "–";
    L.push(`| ${s.round} | ${cell(s.purpose)} (${s.intent})${s.status === "failed" ? ` — failed: ${cell(s.error ?? "")}` : s.usable ? "" : ` — unusable: ${s.unusableReason}`} | ${s.returned} | ${s.accepted} | ${s.withViews} | ${s.withFollowers} | ${rejected} | ${usd(s.costUsd)} | ${s.seconds} |`);
  }
  L.push("");
  for (const s of r.angles) if (s.ran.length) L.push(`- ${s.key} actually searched: ${s.ran.map((q) => `\`${cell(q)}\``).join(" · ")}`);
  L.push("");

  L.push("## Confirming re-read of featured posts", "");
  L.push(`- ${r.confirm.attempted} featured posts read again by id: ${r.confirm.confirmed} confirmed (same author, and the same text or the same numbers), ${r.confirm.mismatched} removed for a mismatch, ${r.confirm.notReturned} not returned; cost ${usd(r.confirm.costUsd)}${r.confirm.attempted ? ` (${usd(r.confirm.costUsd / r.confirm.attempted)} per post)` : ""}`);
  for (const e of removed) L.push(`- Removed: ${e.post.url} was reported as @${e.post.handle} but the re-read disagreed.`);
  L.push(`- Follower counts looked up for ${r.profiles.attempted} creators of featured posts: ${r.profiles.found} found; cost ${usd(r.profiles.costUsd)}`, "");

  L.push("## Re-reading posts for missing numbers", "");
  L.push(`- ${r.fill.attempted} posts re-read, ${r.fill.returned} came back, ${r.fill.gainedViews} gained a view count, cost ${usd(r.fill.costUsd)}${r.fill.attempted ? ` (${usd(r.fill.costUsd / r.fill.attempted)} per post)` : ""}`, "");

  if (r.baselines.length) {
    L.push("## Creators compared with their own recent posts", "");
    L.push("| Creator | Followers | Posts returned | Kept | With views | History | Usual views | Cost | Seconds |", "|---|---|---|---|---|---|---|---|---|");
    for (const b of r.baselines) L.push(`| @${b.handle}${b.status === "failed" ? ` — failed: ${cell(b.error ?? "")}` : ""} | ${n(b.followers)} | ${b.returned} | ${b.accepted} | ${b.withViews} | ${b.reliability} (${b.sample}) | ${n(b.medianViews)} | ${usd(b.costUsd)} | ${b.seconds} |`);
    L.push("");
  }

  L.push("## Measured cost", "", ...costTable(r.ledger), "");
  return L.join("\n");
}

/* ------------------------------------------------------------------------------------------------
 * Main
 * ---------------------------------------------------------------------------------------------- */

async function main(): Promise<void> {
  const custom = arg("question");
  const names = custom ? ["custom"] : (arg("niche") || "seo").split(",").map((s) => s.trim()).filter(Boolean);
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
  mkdirSync(outDir, { recursive: true });
  if (jsonDir) mkdirSync(jsonDir, { recursive: true });

  for (const niche of names) {
    const question = custom ?? NICHES[niche];
    if (!question) {
      console.error(`Unknown niche "${niche}". Known: ${Object.keys(NICHES).join(", ")}`);
      continue;
    }
    const result = await runQuestion(niche, question);
    const file = join(outDir, `${stamp}-${niche}.md`);
    writeFileSync(file, render(result));
    console.log(`[${niche}] report: ${file}`);
    if (jsonDir) {
      const dump = {
        ...result,
        entries: result.entries.map((e) => ({ ...e, angles: [...e.angles] })),
      };
      writeFileSync(join(jsonDir, `${stamp}-${niche}.json`), JSON.stringify(dump, null, 1));
    }
    if (result.fatal) {
      console.error(`[${niche}] stopped: ${result.fatal}`);
      if (/auth|billing/i.test(result.fatal)) break;
    }
  }
  const total = ledger.reduce((s, r) => s + (r.cost_usd ?? 0), 0);
  console.log(`\nAll runs: ${ledger.length} requests, measured cost $${total.toFixed(4)}`);
  console.log(costTable(ledger).join("\n"));
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);

// Keeps OpResult in the public surface this script documents (cost and duration come from it).
export type { OpResult };
