/**
 * The offline research provider (INTEL_FAKE_PROVIDER=1).
 *
 * Nothing here touches the network or the database: the ledger writer is replaced by one that keeps
 * rows in memory, the simulated delay is switched off, and the provider's clock is pinned so that
 * "now" is the same in every run.
 *
 * The provider's answers are checked the way the application uses them: search results go through
 * the integrity gate, timelines become account baselines, and the qualification engine classes the
 * posts — so the tests show that the offline world gives every later stage something real to do.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

vi.mock("@/lib/events", () => ({
  logEvent: vi.fn(async () => undefined),
  audit: vi.fn(async () => undefined),
}));

import { ProviderError } from "@/lib/errors";
import { logEvent } from "@/lib/events";
import { computeBaseline } from "@/lib/intel/baseline";
import { assessPost, isProvenExample } from "@/lib/intel/qualify";
import { isPlausiblePostId, isValidPostId, normalizeHandle, parsePostUrl, postIdToDate } from "@/lib/intel/snowflake";
import type { Assessment, Baseline } from "@/lib/intel/types";
import { validateCandidates, type RawPostCandidate, type ValidatedPost } from "@/lib/intel/validate";
import {
  AngleIntentSchema,
  AngleSchema,
  BriefSchema,
  DraftItemSchema,
  DraftKindSchema,
  DraftPlatformSchema,
  EvidenceItemSchema,
  PatternKindSchema,
  ReportDraftSchema,
  type Angle,
  type AngleIntent,
  type Brief,
  type EvidenceItem,
} from "@/lib/research/types";
import { DEFAULT_POLICY } from "@/lib/settings/policy";
import { configureFake, FAKE_MODEL, fakeProbe, fakeProvider } from "@/lib/xai/fake";
import { searchFingerprint, setLedgerWriter, type LedgerRow } from "@/lib/xai/ledger";
import type { AngleMemory, CallContext, FetchTimelineInput, LensKey, OpResult, PlanResearchInput, SearchOutcome, SearchPostsInput, WriteBriefInput } from "@/lib/xai/types";

/* ------------------------------------------------------------------------------------------------
 * Fixed surroundings
 * ---------------------------------------------------------------------------------------------- */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = new Date("2026-12-11T12:00:00Z");
const TODAY = "2026-12-11";
// The offline provider ignores which model is asked for.
const MODEL = "grok-4.7";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const rules = DEFAULT_POLICY.qualification;
const INTENTS: readonly AngleIntent[] = AngleIntentSchema.options;
const LENSES: readonly LensKey[] = ["standouts", "momentum", "voices", "debates", "creators", "patterns", "opportunities"];
/** The cast of one subject: creators, ordinary people and the two look-alike accounts. */
const SEO_CAST = /^demo_seo_(ana|ben|cho|dev|eli|fay|gus|hal|ivy|jon|kai|lux|ray|sam|tia|uma|vic|wes|ozz|pip)$/;
const LOOKALIKE = /_(ozz|pip)$/;

const CTX: CallContext = { origin: "system", userId: "11111111-1111-4111-8111-111111111111", runId: "22222222-2222-4222-8222-222222222222", jobId: null };

const PRIVATE_OBJECTIVE = "OBJECTIVE-7731 win more patients for my dental clinic";

const BRIEF: Brief = {
  objective: PRIVATE_OBJECTIVE,
  mode: "discover_content",
  topic: { name: "Technical SEO", description: "Crawling, indexing and site speed for search engines." },
  relevance: {
    scope: "The post is about making websites easier for search engines to crawl, index and rank.",
    include: ["site speed", "structured data"],
    exclude: ["gardening seeds", "people whose name is Seo"],
  },
  audience: null,
  window_days: 14,
  language: "en",
  wants: ["examples", "patterns"],
  handles: [],
  post_urls: [],
  assumptions: [],
};

function angle(overrides: Partial<Angle> = {}): Angle {
  return {
    key: "top-content",
    purpose: "Technical SEO posts that performed strongly",
    intent: "top_content",
    instructions: "Find the strongest posts in the window.",
    queries: ['"technical seo" teardown', "site speed audit"],
    from_date: null,
    to_date: null,
    allow_handles: [],
    exclude_handles: [],
    lens: null,
    ...overrides,
  };
}

/** Two weeks that ended yesterday. */
function searchInput(overrides: Partial<SearchPostsInput> = {}): SearchPostsInput {
  return { model: MODEL, today: TODAY, brief: BRIEF, angle: angle(), fromDate: "2026-11-27", toDate: "2026-12-10", maxTurns: 4, maxPosts: 18, ...overrides };
}

function timelineInput(handle: string, overrides: Partial<FetchTimelineInput> = {}): FetchTimelineInput {
  return { model: MODEL, today: TODAY, handle, sinceDays: rules.baselineWindowDays, maxPosts: 20, maxTurns: 3, ...overrides };
}

let rows: LedgerRow[] = [];

beforeEach(() => {
  rows = [];
  setLedgerWriter({
    async insert(row) {
      rows.push(row);
    },
    async updateOutcome() {},
  });
  configureFake({ latency: false, now: () => NOW });
  vi.mocked(logEvent).mockClear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  configureFake();
  setLedgerWriter(null);
});

/* ------------------------------------------------------------------------------------------------
 * Reading what the provider returned
 * ---------------------------------------------------------------------------------------------- */

type Seen = { id: string; handle: string; time: number; candidate: RawPostCandidate };

/** Every candidate with its id, its author and the publish time DECODED from the id. */
function seen(outcome: SearchOutcome): Seen[] {
  return outcome.candidates.map((candidate) => {
    const parsed = parsePostUrl(String(candidate.url));
    const published = parsed ? postIdToDate(parsed.id) : null;
    if (!parsed || !parsed.handle || !published) throw new Error(`not a post URL with a valid id: ${String(candidate.url)}`);
    return { id: parsed.id, handle: parsed.handle, time: published.getTime(), candidate };
  });
}

function idsOf(outcome: SearchOutcome): string[] {
  return seen(outcome).map((post) => post.id);
}

/** Through the integrity gate, with citations required — the way a real response is stored. */
function gate(outcome: SearchOutcome, notBefore?: Date) {
  return validateCandidates(outcome.candidates, { citations: outcome.citations, requireCitations: true, now: NOW, notBefore });
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

async function failureOf(pending: Promise<unknown>): Promise<ProviderError> {
  try {
    await pending;
  } catch (error) {
    if (error instanceof ProviderError) return error;
    throw error;
  }
  throw new Error("the operation was expected to fail");
}

/** The value matches the schema exactly: valid, and without fields the schema does not know. */
function conforms(schema: z.ZodType, value: unknown): void {
  const parsed = schema.safeParse(value);
  expect(parsed.success ? [] : parsed.error.issues).toEqual([]);
  if (parsed.success) expect(parsed.data).toEqual(value);
}

/** Every alias a piece of writing refers to: in reference fields and in "[P3]" mentions in its text. */
function referencesIn(value: unknown): Set<string> {
  const found = new Set<string>();
  const walk = (node: unknown, key: string | null) => {
    if (typeof node === "string") {
      if (key === "alias" || key === "finding" || key === "evidence" || key === "findings") found.add(node);
      for (const match of node.matchAll(/\[\s*([PF]\d{1,3})\s*\]/g)) found.add(match[1]);
    } else if (Array.isArray(node)) {
      for (const item of node) walk(item, key);
    } else if (typeof node === "object" && node !== null) {
      for (const [childKey, child] of Object.entries(node)) walk(child, childKey);
    }
  };
  walk(value, null);
  return found;
}

function expectSubset(actual: Iterable<string>, allowed: Iterable<string>): void {
  const permitted = new Set(allowed);
  expect([...actual].filter((entry) => !permitted.has(entry))).toEqual([]);
}

/* ------------------------------------------------------------------------------------------------
 * The application's own pipeline, run on the provider's answers
 * ---------------------------------------------------------------------------------------------- */

/** What is known about an account once its timeline was read: what is normal for it, and how many follow it. */
type Known = { baseline: Baseline; followers: number | null };

/** An account's timeline turned into its baseline, as the engine does before calling anything a breakout. */
async function profileOf(handle: string): Promise<Known & { history: ValidatedPost[]; outcome: SearchOutcome }> {
  const outcome = (await fakeProvider.fetchTimeline(CTX, timelineInput(handle))).data;
  const history = gate(outcome).accepted;
  const baseline = computeBaseline(
    history.map((post) => ({ platformPostId: post.platformPostId, postedAt: post.postedAt, observedAt: outcome.observedAt, postType: post.postType, metrics: post.metrics })),
    { now: NOW, windowDays: rules.baselineWindowDays, minAgeHours: rules.baselineMinAgeHours, minSample: rules.baselineMinSample },
  );
  // The follower count comes from the profile: no post shows it.
  const followers = outcome.profile?.followers;
  return { baseline, followers: typeof followers === "number" ? followers : null, history, outcome };
}

/** Follower counts as profile lookups report them — the only place they are shown. */
async function followersOf(handles: Iterable<string>): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  for (const handle of new Set(handles)) {
    const { data } = await fakeProvider.fetchProfile(CTX, { model: MODEL, today: TODAY, handle });
    counts.set(handle, Number(data.profile?.followers));
  }
  return counts;
}

/** Class a post at first sight (`known` null: only what the post itself shows) or after its author was read. */
function assess(post: ValidatedPost, known: Known | null): Assessment {
  return assessPost(
    {
      platformPostId: post.platformPostId,
      postedAt: post.postedAt,
      observedAt: NOW,
      metrics: post.metrics,
      postType: post.postType,
      mediaType: post.mediaType,
      authorFollowers: known ? known.followers : post.authorFollowers,
    },
    { baseline: known ? known.baseline : null, cohort: null, rules, now: NOW },
  );
}

function evidenceItem(alias: string, post: ValidatedPost, assessment: Assessment, relevance: number, followers: number | null): EvidenceItem {
  const { facts, flags } = assessment;
  return EvidenceItemSchema.parse({
    alias,
    post_id: `post-${post.platformPostId}`,
    platform: "x",
    platform_post_id: post.platformPostId,
    url: post.url,
    handle: post.handle,
    display_name: post.displayName,
    followers,
    text: post.text,
    post_type: post.postType,
    media_type: post.mediaType,
    posted_at: post.postedAt.toISOString(),
    observed_at: NOW.toISOString(),
    metrics: post.metrics,
    classification: assessment.classification,
    score: assessment.score,
    performance: assessment.summary,
    facts: {
      age_hours: facts.ageHours,
      engagement_rate: facts.engagementRate,
      follower_reach: facts.followerReach,
      baseline_median_views: facts.baselineMedianViews,
      baseline_sample: facts.baselineSample,
      baseline_reliability: facts.baselineReliability,
      outlier_ratio: facts.outlierRatio,
      niche_percentile: facts.nichePercentile,
      observed_velocity: facts.observedVelocity,
      observation_count: 1,
    },
    flags: {
      typical_for_account: flags.typicalForAccount,
      large_account_unverified: flags.largeAccountUnverified,
      still_growing: flags.stillGrowing,
      exceptional: flags.exceptional,
      small_account: flags.smallAccount,
      views_unavailable: flags.viewsUnavailable,
      weak_engagement: flags.weakEngagement,
    },
    relevance,
    role: isProvenExample(assessment) ? "example" : assessment.classification === "emerging" ? "emerging" : "discussion",
    analysis: null,
    evidence_kind: "provider_reported",
  });
}

type Gathered = {
  posts: ValidatedPost[];
  /** Relevance per post id, from the offline judge. */
  relevance: Map<string, number>;
  /** On-topic posts with something to learn from, strongest first, aliased P1…Pn. */
  evidence: EvidenceItem[];
};

/** Three searches, judged, profiled and classed: the evidence a report would be written from. */
async function gather(): Promise<Gathered> {
  const found = new Map<string, ValidatedPost>();
  for (const [intent, maxPosts] of [
    ["top_content", 18],
    ["audience_voice", 10],
    ["debate", 10],
  ] as const) {
    const outcome = (await fakeProvider.searchPosts(CTX, searchInput({ angle: angle({ key: intent.replace(/_/g, "-"), intent }), maxPosts }))).data;
    for (const post of gate(outcome).accepted) if (!found.has(post.platformPostId)) found.set(post.platformPostId, post);
  }
  const posts = [...found.values()];

  const judged = await fakeProvider.judgeRelevance(CTX, {
    model: MODEL,
    objective: BRIEF.objective,
    topic: BRIEF.topic,
    relevance: BRIEF.relevance,
    posts: posts.map((post, index) => ({ alias: `P${index + 1}`, text: post.text })),
  });
  const relevance = new Map<string, number>();
  for (const judgement of judged.data.judgements) relevance.set(posts[Number(judgement.alias.slice(1)) - 1].platformPostId, judgement.relevance);

  const authors = new Map<string, Known>();
  for (const handle of new Set(posts.map((post) => post.handle))) authors.set(handle, await profileOf(handle));

  const kept = posts
    .map((post) => ({ post, assessment: assess(post, authors.get(post.handle) ?? null), relevance: relevance.get(post.platformPostId) ?? 0 }))
    .filter((entry) => entry.relevance >= 0.6 && entry.assessment.classification !== "unqualified")
    .sort((a, b) => b.assessment.score - a.assessment.score);
  const evidence = kept.map((entry, index) => evidenceItem(`P${index + 1}`, entry.post, entry.assessment, entry.relevance, authors.get(entry.post.handle)?.followers ?? null));
  return { posts, relevance, evidence };
}

/* ------------------------------------------------------------------------------------------------
 * Search results
 * ---------------------------------------------------------------------------------------------- */

describe("offline searchPosts", () => {
  it("answers the same search with the same posts, whoever asks and whenever", async () => {
    const first = await fakeProvider.searchPosts(CTX, searchInput());
    const again = await fakeProvider.searchPosts(CTX, searchInput());
    expect(again.data).toEqual(first.data);

    // Who asked, which model was named and how the angle is worded change nothing about what is found.
    const reworded = await fakeProvider.searchPosts({ origin: "user" }, searchInput({ model: "another-model", maxTurns: 9, angle: angle({ key: "renamed", purpose: "Other words", instructions: "Other words." }) }));
    expect(reworded.data).toEqual(first.data);

    // Three hours later: the same posts with the same numbers, observed at the new time.
    const later = new Date(NOW.getTime() + 3 * HOUR);
    configureFake({ latency: false, now: () => later });
    const second = await fakeProvider.searchPosts(CTX, searchInput());
    expect(second.data.observedAt).toEqual(later);
    expect(first.data.observedAt).toEqual(NOW);
    expect({ ...second.data, observedAt: null }).toEqual({ ...first.data, observedAt: null });
  });

  it("answers a different search with different posts", async () => {
    const first = idsOf((await fakeProvider.searchPosts(CTX, searchInput())).data);
    for (const changed of [
      searchInput({ angle: angle({ queries: ["site speed checklist"] }) }),
      searchInput({ angle: angle({ intent: "creators" }) }),
      searchInput({ toDate: "2026-12-09" }),
      searchInput({ brief: { ...BRIEF, topic: { name: "Email deliverability", description: "" } } }),
    ]) {
      const other = idsOf((await fakeProvider.searchPosts(CTX, changed)).data);
      expect(other.length).toBeGreaterThan(0);
      expect(other.filter((id) => first.includes(id))).toEqual([]);
    }
  });

  it.each([
    ["one day", "2026-12-05", "2026-12-05"],
    ["three days", "2026-12-08", "2026-12-10"],
    ["two weeks", "2026-11-27", "2026-12-10"],
    ["a week that ends today", "2026-12-05", "2026-12-11"],
    ["three months", "2026-09-12", "2026-12-10"],
  ])("gives every post a valid X post id whose publish time lies inside the window: %s", async (_label, fromDate, toDate) => {
    const start = Date.parse(`${fromDate}T00:00:00Z`);
    const end = Date.parse(`${toDate}T00:00:00Z`) + DAY;

    for (const intent of INTENTS) {
      const { data } = await fakeProvider.searchPosts(CTX, searchInput({ angle: angle({ intent }), fromDate, toDate, maxPosts: 40 }));
      expect(data.usable).toBe(true);
      const posts = seen(data);
      expect(posts.length).toBeGreaterThan(10);
      expect(posts.length).toBeLessThanOrEqual(40);
      expect(new Set(posts.map((post) => post.id)).size).toBe(posts.length);

      for (const post of posts) {
        expect(isValidPostId(post.id)).toBe(true);
        expect(isPlausiblePostId(post.id, NOW)).toBe(true);
        expect(post.time).toBeGreaterThanOrEqual(start);
        expect(post.time).toBeLessThan(end);
        // Nothing is dated later than the moment the search ran.
        expect(post.time).toBeLessThan(NOW.getTime());
        // What the post says about itself agrees with its id.
        expect(post.candidate.postedAt).toBe(new Date(post.time).toISOString());
        expect(post.candidate.handle).toBe(post.handle);
      }

      // The integrity gate, with citations required and the window enforced, keeps every one of them.
      const checked = gate(data, new Date(start));
      expect(checked.rejected).toEqual([]);
      expect(checked.duplicates).toBe(0);
      expect(checked.accepted).toHaveLength(posts.length);
      expect(checked.accepted.flatMap((post) => post.flags)).toEqual([]);
      expect(checked.accepted.every((post) => post.cited)).toBe(true);
    }
  });

  it("cites every post it returns, in the form https://x.com/<handle>/status/<id>", async () => {
    const { data } = await fakeProvider.searchPosts(CTX, searchInput());
    const posts = seen(data);

    expect(data.citations).toEqual(posts.map((post) => `https://x.com/${post.handle}/status/${post.id}`));
    expect(data.citations).toEqual(data.candidates.map((candidate) => candidate.url));
    expect(data.postsFetched).toBe(posts.length);
    expect(data.usersFetched).toBe(0);
    expect(data.profile).toBeNull();
    expect(data.unusableReason).toBeNull();

    // The citations are what lets the posts through: without them the gate keeps nothing.
    const uncited = validateCandidates(data.candidates, { citations: [], requireCitations: true, now: NOW });
    expect(uncited.accepted).toEqual([]);
    expect(new Set(uncited.rejected.map((rejection) => rejection.reason))).toEqual(new Set(["not_cited"]));
  });

  it("reports the searches it claims to have run, and useful leads", async () => {
    const { data } = await fakeProvider.searchPosts(CTX, searchInput());

    expect(data.toolCalls).toEqual([
      { name: "x_keyword_search", arguments: '{"query":"\\"technical seo\\" teardown"}' },
      { name: "x_keyword_search", arguments: '{"query":"site speed audit"}' },
      { name: "x_semantic_search", arguments: '{"query":"Technical SEO"}' },
    ]);
    expect(data.searchCalls).toBe(3);
    expect(data.notes).toBe("Demo provider: ran 3 searches and returned 18 generated posts dated 2026-11-27 to 2026-12-10.");
    expect(data.leads.next_queries.length).toBeGreaterThan(0);
    expect(data.leads.related_topics).toEqual(["site speed", "structured data"]);
    // The creators it points to are authors of posts in this very result.
    expect(data.leads.creators.length).toBeGreaterThan(0);
    expectSubset(data.leads.creators, seen(data).map((post) => post.handle));

    // Without starting queries it searches for the subject itself.
    const bare = await fakeProvider.searchPosts(CTX, searchInput({ angle: angle({ queries: [] }) }));
    expect(bare.data.toolCalls[0]).toEqual({ name: "x_keyword_search", arguments: '{"query":"\\"Technical SEO\\" -is:retweet"}' });
  });

  it("returns nothing, and says so, when no post can exist in the window", async () => {
    for (const [fromDate, toDate] of [
      // Not happened yet.
      ["2026-12-20", "2026-12-25"],
      // Before X post ids carried a publish time.
      ["2009-01-01", "2009-01-31"],
    ]) {
      const result = await fakeProvider.searchPosts(CTX, searchInput({ fromDate, toDate }));
      expect(result.data).toMatchObject({ usable: false, unusableReason: "nothing_fetched", candidates: [], citations: [], postsFetched: 0, profile: null });
      expect(result.data.notes).toBe(`Demo provider: no posts fall inside ${fromDate} to ${toDate}.`);
    }
    // An honest empty answer is still a completed request.
    expect(rows.map((row) => [row.status, row.posts_fetched])).toEqual([
      ["ok", 0],
      ["ok", 0],
    ]);
  });

  it("leaves out posts that would be younger than the search itself", async () => {
    // Early on the last day of the window: most of that day has not happened yet.
    const early = new Date("2026-12-10T06:00:00Z");
    configureFake({ latency: false, now: () => early });

    const { data } = await fakeProvider.searchPosts(CTX, searchInput({ today: "2026-12-10", angle: angle({ intent: "rising_content" }), maxPosts: 30 }));
    const posts = seen(data);

    expect(posts.length).toBeGreaterThan(10);
    expect(posts.length).toBeLessThan(30);
    for (const post of posts) expect(post.time).toBeLessThan(early.getTime() - 9 * 60_000);
    expect(validateCandidates(data.candidates, { citations: data.citations, requireCitations: true, now: early }).rejected).toEqual([]);
  });

  it("returns as many posts as were asked for, within bounds", async () => {
    const sizes: number[] = [];
    for (const maxPosts of [0, 1, 5, 18, 100, 5000]) sizes.push((await fakeProvider.searchPosts(CTX, searchInput({ maxPosts }))).data.candidates.length);
    expect(sizes).toEqual([1, 1, 5, 18, 100, 100]);

    // A longer answer starts with the shorter one: asking for more does not reshuffle what was found.
    const five = idsOf((await fakeProvider.searchPosts(CTX, searchInput({ maxPosts: 5 }))).data);
    const eighteen = idsOf((await fakeProvider.searchPosts(CTX, searchInput({ maxPosts: 18 }))).data);
    expect(eighteen.slice(0, 5)).toEqual(five);
  });

  it("uses obviously synthetic handles, the same cast for every search on a subject", async () => {
    const cast = new Set<string>();
    for (const intent of INTENTS) {
      const { data } = await fakeProvider.searchPosts(CTX, searchInput({ angle: angle({ intent }), maxPosts: 30 }));
      for (const candidate of data.candidates) {
        const handle = String(candidate.handle);
        expect(handle).toMatch(SEO_CAST);
        expect(normalizeHandle(handle)).toBe(handle);
        expect(String(candidate.displayName)).toMatch(/^Demo [A-Z][a-z]{2}$/);
        cast.add(handle);
      }
    }
    expect(cast.size).toBeGreaterThanOrEqual(15);
  });

  it("shows no follower count on a post, as the real search tool does not: only a profile lookup does", async () => {
    const found = (await fakeProvider.searchPosts(CTX, searchInput({ maxPosts: 30 }))).data;
    expect(found.candidates.length).toBeGreaterThan(20);
    for (const candidate of found.candidates) expect(candidate.authorFollowers).toBeNull();

    // Neither does a post in an account's own timeline, nor a post that is read again.
    const timeline = (await fakeProvider.fetchTimeline(CTX, timelineInput("demo_seo_ana"))).data;
    for (const candidate of timeline.candidates) expect(candidate.authorFollowers).toBeNull();
    const reread = (await fakeProvider.fetchPosts(CTX, { model: MODEL, today: TODAY, posts: seen(found).slice(0, 4).map((post) => ({ id: post.id, url: String(post.candidate.url), handle: post.handle })), maxTurns: 2 })).data;
    expect(reread.candidates).toHaveLength(4);
    for (const candidate of reread.candidates) expect(candidate.authorFollowers).toBeNull();

    // The profile is where the count is, and it is the same wherever the account is looked up.
    expect(timeline.profile?.followers).toEqual(expect.any(Number));
    expect((await followersOf(["demo_seo_ana"])).get("demo_seo_ana")).toBe(timeline.profile?.followers);
  });

  it.each([
    ["Technical SEO", "seo"],
    ["Email deliverability", "email"],
    ["AI", "ai"],
    ["C++ game development", "game"],
    ["Sustainability", "sustai"],
    ["!!!", "topic"],
  ])("names the accounts of the subject %s demo_%s_…, and has them write about it", async (topic, tag) => {
    const { data } = await fakeProvider.searchPosts(CTX, searchInput({ brief: { ...BRIEF, topic: { name: topic, description: "" } } }));
    expect(data.candidates).toHaveLength(18);
    for (const candidate of data.candidates) {
      const handle = String(candidate.handle);
      expect(handle).toMatch(new RegExp(`^demo_${tag}_[a-z]{3}$`));
      expect(handle.length).toBeLessThanOrEqual(15);
      // The subject is named in the text, so a judge that reads the text has something to go on.
      expect(String(candidate.text).toLowerCase()).toContain(topic.toLowerCase());
    }
    expect(gate(data).accepted).toHaveLength(18);
  });

  it("returns only the named accounts when the search is limited to them", async () => {
    const { data } = await fakeProvider.searchPosts(CTX, searchInput({ angle: angle({ intent: "specific", allow_handles: ["@demo_seo_ana", "indie_maker", "not a handle!"], exclude_handles: ["demo_seo_ana"] }) }));

    expect(new Set(data.candidates.map((candidate) => candidate.handle))).toEqual(new Set(["demo_seo_ana", "indie_maker"]));
    expect(data.candidates.length).toBeGreaterThan(8);
    // An account outside the cast still gets a stable, clearly synthetic identity.
    const outsider = data.candidates.find((candidate) => candidate.handle === "indie_maker");
    expect(outsider?.displayName).toBe("indie_maker (demo)");
    expect(gate(data).rejected).toEqual([]);
  });

  it("leaves excluded accounts out", async () => {
    const large = ["demo_seo_ana", "demo_seo_fay", "@demo_seo_kai"];
    const { data } = await fakeProvider.searchPosts(CTX, searchInput({ angle: angle({ exclude_handles: large }), maxPosts: 30 }));

    expect(data.candidates.length).toBeGreaterThan(15);
    const handles = new Set(data.candidates.map((candidate) => String(candidate.handle)));
    for (const handle of ["demo_seo_ana", "demo_seo_fay", "demo_seo_kai"]) expect(handles.has(handle)).toBe(false);
    // Those three are the subject's large accounts (their profiles say so), so none is left.
    const followers = await followersOf([...handles, "demo_seo_ana", "demo_seo_fay", "demo_seo_kai"]);
    for (const handle of ["demo_seo_ana", "demo_seo_fay", "demo_seo_kai"]) expect(followers.get(handle)).toBeGreaterThanOrEqual(rules.largeAccountFollowers);
    for (const handle of handles) expect(followers.get(handle)).toBeLessThan(rules.largeAccountFollowers);
  });

  it("reports posts in the language that was asked for", async () => {
    const german = await fakeProvider.searchPosts(CTX, searchInput({ brief: { ...BRIEF, language: "DE" } }));
    expect(new Set(german.data.candidates.map((candidate) => candidate.language))).toEqual(new Set(["de"]));
    const unclear = await fakeProvider.searchPosts(CTX, searchInput({ brief: { ...BRIEF, language: "anything" } }));
    expect(new Set(unclear.data.candidates.map((candidate) => candidate.language))).toEqual(new Set(["en"]));
  });

  it("refuses a window that is not a valid pair of dates", async () => {
    for (const [fromDate, toDate] of [
      ["2026-12-10", "2026-12-01"],
      ["2026-02-30", "2026-03-05"],
      ["last week", "today"],
    ]) {
      const error = await failureOf(fakeProvider.searchPosts(CTX, searchInput({ fromDate, toDate })));
      expect(error.kind).toBe("invalid_request");
      expect(error.callId).toBe(rows[rows.length - 1].id);
    }
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({ model: "fake", operation: "search", status: "rejected", error_code: "invalid_input", cost_usd: 0, cost_source: "unknown" });
  });
});

/* ------------------------------------------------------------------------------------------------
 * The mix of posts
 * ---------------------------------------------------------------------------------------------- */

describe("offline search results as a realistic mix", () => {
  it("reports only whole, non-negative numbers, and null for what was not shown — never zero views", async () => {
    let withoutViews = 0;
    for (const intent of INTENTS) {
      const { data } = await fakeProvider.searchPosts(CTX, searchInput({ angle: angle({ intent }), maxPosts: 30 }));
      for (const candidate of data.candidates) {
        for (const value of [candidate.views, candidate.likes, candidate.replies, candidate.reposts, candidate.quotes, candidate.bookmarks]) {
          if (value !== null) expect(Number.isInteger(value) && Number(value) >= 0).toBe(true);
        }
        expect(candidate.views).not.toBe(0);
        expect(Number(candidate.likes)).toBeGreaterThan(0);
        // Not shown on a post, so not known: null, never a guess and never zero.
        expect(candidate.authorFollowers).toBeNull();
        expect(["original", "reply", "quote"]).toContain(candidate.postType);
        expect(["none", "image", "video", "link"]).toContain(candidate.mediaType);
        if (candidate.views === null) withoutViews++;
      }
      // Every search has posts whose view count the tool did not show.
      expect(data.candidates.some((candidate) => candidate.views === null)).toBe(true);
    }
    expect(withoutViews).toBeGreaterThanOrEqual(INTENTS.length);
  });

  it("mixes strong posts from large accounts, young posts and a few look-alikes into a search for top content", async () => {
    const { data } = await fakeProvider.searchPosts(CTX, searchInput());
    const posts = seen(data);
    expect(posts).toHaveLength(18);

    // How big each author is, as their profiles report it.
    const followers = await followersOf(posts.map((post) => post.handle));
    const large = posts.filter((post) => Number(followers.get(post.handle)) >= rules.largeAccountFollowers);
    const young = posts.filter((post) => NOW.getTime() - post.time <= rules.emergingMaxAgeHours * HOUR);
    const lookalikes = posts.filter((post) => LOOKALIKE.test(post.handle));
    const withoutViews = posts.filter((post) => post.candidate.views === null);

    expect(large.length).toBeGreaterThanOrEqual(3);
    expect(young.length).toBeGreaterThanOrEqual(2);
    expect(lookalikes.length).toBeGreaterThanOrEqual(1);
    expect(lookalikes.length).toBeLessThanOrEqual(3);
    expect(withoutViews.length).toBeGreaterThanOrEqual(1);
    expect(withoutViews.length).toBeLessThanOrEqual(3);
    // Young posts come from small accounts and have already been seen by more than twice their followers.
    for (const post of young) {
      const size = Number(followers.get(post.handle));
      expect(size).toBeLessThan(rules.smallAccountFollowers);
      expect(Number(post.candidate.views) / size).toBeGreaterThanOrEqual(rules.emergingMinFollowerReach);
    }
    // Most of the result is spread over several authors rather than one loud account.
    expect(new Set(posts.map((post) => post.handle)).size).toBeGreaterThanOrEqual(8);
  });

  it("shapes each kind of search differently", async () => {
    const share = async (intent: AngleIntent, test: (post: Seen) => boolean): Promise<number> => {
      const posts = seen((await fakeProvider.searchPosts(CTX, searchInput({ angle: angle({ intent }), maxPosts: 16 }))).data);
      return posts.filter(test).length / posts.length;
    };
    const isYoung = (post: Seen) => NOW.getTime() - post.time <= rules.emergingMaxAgeHours * HOUR;
    const isQuestionOrWish = (post: Seen) => /\?|I wish|I keep hearing/.test(String(post.candidate.text));
    const isContested = (post: Seen) => /opinion|hot take|disagree|counterpoint|is dead|honest answer/i.test(String(post.candidate.text));
    // The subject's three large accounts, by what their profiles report.
    const followers = await followersOf(["demo_seo_ana", "demo_seo_fay", "demo_seo_kai"]);
    for (const count of followers.values()) expect(count).toBeGreaterThanOrEqual(rules.largeAccountFollowers);
    const isLarge = (post: Seen) => followers.has(post.handle);

    expect(await share("rising_content", isYoung)).toBeGreaterThan(await share("top_content", isYoung));
    expect(await share("audience_voice", isQuestionOrWish)).toBeGreaterThanOrEqual(0.4);
    expect(await share("debate", isContested)).toBeGreaterThanOrEqual(0.3);
    expect(await share("top_content", isQuestionOrWish)).toBe(0);
    // Looking for lesser-known creators finds fewer large accounts than looking for top content.
    expect(await share("lesser_known", isLarge)).toBeLessThan(await share("top_content", isLarge));
  });

  it("includes a few look-alike posts for the relevance judge to reject, and only those are rejected", async () => {
    for (const intent of INTENTS) {
      const { data } = await fakeProvider.searchPosts(CTX, searchInput({ angle: angle({ intent }), maxPosts: 16 }));
      const posts = seen(data);
      const judged = await fakeProvider.judgeRelevance(CTX, {
        model: MODEL,
        objective: BRIEF.objective,
        topic: BRIEF.topic,
        relevance: BRIEF.relevance,
        posts: posts.map((post, index) => ({ alias: `P${index + 1}`, text: String(post.candidate.text) })),
      });
      expect(judged.data.judgements.map((judgement) => judgement.alias)).toEqual(posts.map((_post, index) => `P${index + 1}`));

      const offTopic: string[] = [];
      judged.data.judgements.forEach((judgement, index) => {
        const post = posts[index];
        if (LOOKALIKE.test(post.handle)) {
          offTopic.push(post.id);
          expect(judgement.relevance).toBeLessThanOrEqual(0.2);
          expect(judgement.off_topic_kind).not.toBeNull();
        } else {
          expect(judgement.relevance).toBeGreaterThanOrEqual(0.8);
          expect(judgement.off_topic_kind).toBeNull();
        }
      });
      // "specific" is about named accounts; every other kind of search drags a couple of look-alikes in.
      if (intent === "specific") expect(offTopic).toEqual([]);
      else {
        expect(offTopic.length).toBeGreaterThanOrEqual(1);
        expect(offTopic.length).toBeLessThanOrEqual(3);
      }
    }
  });

  it("builds look-alikes on the subjects the brief says must be rejected", async () => {
    const { data } = await fakeProvider.searchPosts(CTX, searchInput({ maxPosts: 30 }));
    const texts = data.candidates.filter((candidate) => LOOKALIKE.test(String(candidate.handle))).map((candidate) => String(candidate.text));

    expect(texts.length).toBeGreaterThanOrEqual(3);
    expect(texts.some((text) => text.includes("gardening seeds"))).toBe(true);
    expect(texts.some((text) => text.includes("GIVEAWAY") || text.includes("We are hiring"))).toBe(true);
    // They share the subject's words and hashtag, which is exactly what makes them look related.
    for (const text of texts) {
      expect(text).toContain("Technical SEO");
      expect(text).toContain("#seo");
    }
  });
});

/* ------------------------------------------------------------------------------------------------
 * Timelines, single posts, profiles
 * ---------------------------------------------------------------------------------------------- */

describe("offline fetchTimeline", () => {
  const ACCOUNTS = ["demo_seo_ana", "demo_seo_ben", "demo_seo_cho", "demo_seo_ray", "demo_seo_ozz", "indie_maker"];

  it("returns 12 to 20 of the account's own older posts, newest first, with ordinary numbers", async () => {
    for (const handle of ACCOUNTS) {
      const { data } = await fakeProvider.fetchTimeline(CTX, timelineInput(handle));
      const posts = seen(data);

      expect(data.usable).toBe(true);
      expect(posts.length).toBeGreaterThanOrEqual(12);
      expect(posts.length).toBeLessThanOrEqual(20);
      expect(new Set(posts.map((post) => post.handle))).toEqual(new Set([handle]));
      expect(new Set(posts.map((post) => post.id)).size).toBe(posts.length);
      expect(posts.map((post) => post.time)).toEqual([...posts.map((post) => post.time)].sort((a, b) => b - a));

      for (const post of posts) {
        expect(isPlausiblePostId(post.id, NOW)).toBe(true);
        // Old enough for its numbers to have settled, and inside the look-back.
        expect(NOW.getTime() - post.time).toBeGreaterThanOrEqual(rules.baselineMinAgeHours * HOUR);
        expect(post.time).toBeGreaterThanOrEqual(Date.parse(`${TODAY}T00:00:00Z`) - rules.baselineWindowDays * DAY);
        expect(["original", "quote"]).toContain(post.candidate.postType);
      }

      // Ordinary numbers: nothing in the account's own history stands far above its usual.
      const views = data.candidates.map((candidate) => candidate.views).filter((value): value is number => typeof value === "number");
      expect(views).toHaveLength(posts.length);
      expect(Math.max(...views) / median(views)).toBeLessThan(rules.outlierMinRatio);
      expect(Math.min(...views) / median(views)).toBeGreaterThan(1 / rules.outlierMinRatio);

      const checked = gate(data);
      expect(checked.rejected).toEqual([]);
      expect(checked.accepted.flatMap((post) => post.flags)).toEqual([]);
    }
  });

  it("returns the profile with the timeline", async () => {
    const { data } = await fakeProvider.fetchTimeline(CTX, timelineInput("@demo_seo_ana"));

    expect(data.profile).toEqual({
      handle: "demo_seo_ana",
      displayName: "Demo Ana",
      bio: "Synthetic demo account. Posts about #seo.",
      followers: expect.any(Number),
      following: expect.any(Number),
      verifiedType: "blue",
      userId: expect.stringMatching(/^\d{10}$/),
    });
    expect(Number(data.profile?.followers)).toBeGreaterThanOrEqual(rules.largeAccountFollowers);
    expect(data.usersFetched).toBe(1);
    expect(data.postsFetched).toBe(data.candidates.length);
    expect(data.toolCalls).toEqual([
      { name: "x_keyword_search", arguments: '{"query":"from:demo_seo_ana -is:retweet -is:reply"}' },
      { name: "x_user_search", arguments: '{"query":"demo_seo_ana"}' },
    ]);
    expect(data.citations).toEqual(data.candidates.map((candidate) => candidate.url));
    expect(data.notes).toBe(`Demo provider: returned the ${data.candidates.length} most recent generated posts of @demo_seo_ana.`);
    expect(rows[0]).toMatchObject({ operation: "baseline", status: "ok", users_fetched: 1, posts_fetched: data.candidates.length, search_calls: 2 });
    expect(rows[0].fingerprint).toMatch(/^baseline:[0-9a-f]{40}$/);
  });

  it("returns the same history every time, and the same posts a day later", async () => {
    const first = (await fakeProvider.fetchTimeline(CTX, timelineInput("demo_seo_ben"))).data;
    const again = (await fakeProvider.fetchTimeline(CTX, timelineInput("https://x.com/demo_seo_ben", { model: "another-model", maxTurns: 1 }))).data;
    expect(again).toEqual(first);

    configureFake({ latency: false, now: () => new Date(NOW.getTime() + DAY) });
    const tomorrow = (await fakeProvider.fetchTimeline(CTX, timelineInput("demo_seo_ben", { today: "2026-12-12" }))).data;

    // The history moved on by one day at most: nearly every post is the same post, with the same numbers.
    const before = new Map(first.candidates.map((candidate) => [String(candidate.url), candidate]));
    const shared = tomorrow.candidates.filter((candidate) => before.has(String(candidate.url)));
    expect(shared.length).toBeGreaterThanOrEqual(first.candidates.length - 1);
    for (const candidate of shared) expect(candidate).toEqual(before.get(String(candidate.url)));
    expect(tomorrow.profile).toEqual(first.profile);
  });

  it("agrees with search results about who an account is", async () => {
    const found = (await fakeProvider.searchPosts(CTX, searchInput())).data;
    const authors = new Map(found.candidates.map((candidate) => [String(candidate.handle), candidate]));
    expect(authors.size).toBeGreaterThanOrEqual(8);

    const lookedUp = await followersOf(authors.keys());
    for (const [handle, candidate] of authors) {
      const { data } = await fakeProvider.fetchTimeline(CTX, timelineInput(handle));
      // The same name, and the same size whether the profile comes with a timeline or is looked up alone.
      expect(data.profile).toMatchObject({ handle, displayName: candidate.displayName, followers: lookedUp.get(handle) });
      expect(lookedUp.get(handle)).toBeGreaterThan(0);
      for (const post of data.candidates) expect(post).toMatchObject({ handle, displayName: candidate.displayName });
      // The timeline holds the account's older posts; what the search found is not repeated in it.
      const searchIds = new Set(idsOf(found));
      expect(idsOf(data).filter((id) => searchIds.has(id))).toEqual([]);
    }
  });

  it("respects the number of posts and the look-back that were asked for", async () => {
    const five = (await fakeProvider.fetchTimeline(CTX, timelineInput("demo_seo_ben", { maxPosts: 5 }))).data;
    const full = (await fakeProvider.fetchTimeline(CTX, timelineInput("demo_seo_ben"))).data;
    expect(five.candidates).toEqual(full.candidates.slice(0, 5));

    const week = (await fakeProvider.fetchTimeline(CTX, timelineInput("demo_seo_ben", { sinceDays: 7 }))).data;
    expect(week.candidates.length).toBeLessThanOrEqual(6);
    for (const post of seen(week)) expect(post.time).toBeGreaterThanOrEqual(Date.parse(`${TODAY}T00:00:00Z`) - 7 * DAY);

    // Nothing recent enough: the profile was still fetched, so the answer is usable.
    const none = (await fakeProvider.fetchTimeline(CTX, timelineInput("demo_seo_ben", { sinceDays: 1 }))).data;
    expect(none.candidates).toEqual([]);
    expect(none.usable).toBe(true);
    expect(none.profile).toEqual(full.profile);
  });

  it("refuses a handle that cannot be one", async () => {
    const error = await failureOf(fakeProvider.fetchTimeline(CTX, timelineInput("not a handle!")));
    expect(error.kind).toBe("invalid_request");
    expect(rows).toHaveLength(1);
    expect(error.callId).toBe(rows[0].id);
    expect(rows[0]).toMatchObject({ model: "fake", operation: "baseline", status: "rejected", error_code: "invalid_input", error_message: "The account handle is not valid.", cost_usd: 0 });
  });
});

describe("offline fetchPosts", () => {
  const NUMBERS = ["url", "handle", "displayName", "postedAt", "views", "likes", "replies", "reposts", "quotes", "bookmarks", "authorFollowers", "postType", "mediaType"] as const;
  const numbersOf = (candidate: RawPostCandidate) => Object.fromEntries(NUMBERS.map((key) => [key, candidate[key]]));

  it("reads posts again as exactly the posts they were when they were found", async () => {
    const found = (await fakeProvider.searchPosts(CTX, searchInput())).data;
    const history = (await fakeProvider.fetchTimeline(CTX, timelineInput("demo_seo_ben"))).data;
    const known = [...found.candidates, ...history.candidates];
    const wanted = [...seen(found), ...seen(history)].map((post) => ({ id: post.id, url: String(post.candidate.url), handle: post.handle }));

    const later = new Date(NOW.getTime() + 6 * HOUR);
    configureFake({ latency: false, now: () => later });
    const { data } = await fakeProvider.fetchPosts(CTX, { model: MODEL, today: TODAY, posts: wanted, maxTurns: 3 });

    expect(data.usable).toBe(true);
    expect(data.observedAt).toEqual(later);
    expect(data.candidates.map(numbersOf)).toEqual(known.map(numbersOf));
    // Not only the numbers: the same author and the same words, as when a real post is read twice.
    expect(data.candidates).toEqual(known);
    expect(data.citations).toEqual(known.map((candidate) => candidate.url));
    expect(data.postsFetched).toBe(known.length);
    expect(data.toolCalls).toHaveLength(known.length);
    expect(data.toolCalls[0]).toEqual({ name: "x_thread_fetch", arguments: JSON.stringify({ post_id: wanted[0].id }) });
    expect(validateCandidates(data.candidates, { citations: data.citations, requireCitations: true, now: later }).accepted).toHaveLength(known.length);
    expect(rows[rows.length - 1]).toMatchObject({ operation: "refresh", status: "ok", posts_fetched: known.length });
    expect(rows[rows.length - 1].fingerprint).toMatch(/^refresh:[0-9a-f]{40}$/);
  });

  it("skips ids that are not post ids, repeats, and posts from the future", async () => {
    const real = seen((await fakeProvider.searchPosts(CTX, searchInput({ maxPosts: 2 }))).data);
    const future = String(((BigInt(NOW.getTime() + DAY) - 1288834974657n) << 22n) + 7n);
    expect(isValidPostId(future)).toBe(true);
    // A real-looking id of a post this provider never showed.
    const stranger = String(((BigInt(NOW.getTime() - 3 * DAY) - 1288834974657n) << 22n) + 7n);
    expect(isPlausiblePostId(stranger, NOW)).toBe(true);

    const { data } = await fakeProvider.fetchPosts(CTX, {
      model: MODEL,
      today: TODAY,
      maxTurns: 3,
      posts: [
        { id: real[0].id, url: String(real[0].candidate.url), handle: real[0].handle },
        { id: "123", url: "https://x.com/someone/status/123", handle: "someone" },
        { id: real[0].id, url: String(real[0].candidate.url), handle: real[0].handle },
        { id: future, url: `https://x.com/someone/status/${future}`, handle: "someone" },
        // Known only by its id: it is reported under a synthetic author, never under an invented real one.
        { id: stranger, url: `https://x.com/i/status/${stranger}`, handle: null },
      ],
    });

    expect(idsOf(data)).toEqual([real[0].id, stranger]);
    const unknownAuthor = String(data.candidates[1].handle);
    expect(unknownAuthor).toMatch(/^demo_acct_[a-z]{3}$/);
    expect(data.candidates[1].text).toBe(`Demo post by @${unknownAuthor}, read again.`);
    expect(data.notes).toBe("Demo provider: read 2 of 5 requested posts again.");
    expect(gate(data).rejected).toEqual([]);
  });

  it("returns a post it has shown as the same post, whoever the request says wrote it", async () => {
    const [first, second, third] = seen((await fakeProvider.searchPosts(CTX, searchInput({ brief: { ...BRIEF, language: "de" } }))).data);
    expect(second.handle).not.toBe("demo_seo_zzz");

    const { data } = await fakeProvider.fetchPosts(CTX, {
      model: MODEL,
      today: TODAY,
      maxTurns: 3,
      posts: [
        // By its id alone, the way a confirming second read asks for a post.
        { id: first.id, url: `https://x.com/i/status/${first.id}`, handle: null },
        // Attributed to the wrong account: the real author comes back, so the mix-up can be seen.
        { id: second.id, url: `https://x.com/demo_seo_zzz/status/${second.id}`, handle: "demo_seo_zzz" },
        { id: third.id, url: String(third.candidate.url), handle: third.handle },
      ],
    });

    // Author, words, language and numbers: everything is as it was first shown.
    expect(data.candidates).toEqual([first.candidate, second.candidate, third.candidate]);
    expect(data.citations).toEqual([first.candidate.url, second.candidate.url, third.candidate.url]);
    expect(gate(data).rejected).toEqual([]);
  });

  it("answers from the request alone for a post it never showed, as after a restart", async () => {
    const [post] = seen((await fakeProvider.searchPosts(CTX, searchInput({ maxPosts: 1 }))).data);
    // Restoring the defaults starts a fresh world, the way a new process does.
    configureFake();
    configureFake({ latency: false, now: () => NOW });

    const { data } = await fakeProvider.fetchPosts(CTX, { model: MODEL, today: TODAY, maxTurns: 3, posts: [{ id: post.id, url: String(post.candidate.url), handle: null }] });

    // The author named in the URL and the same numbers; only the wording is a stand-in.
    expect(data.candidates).toHaveLength(1);
    expect(numbersOf(data.candidates[0])).toEqual(numbersOf(post.candidate));
    expect(data.candidates[0].text).toBe(`Demo post by @${post.handle}, read again.`);
    expect(data.candidates[0].text).not.toBe(post.candidate.text);
  });

  it("returns nothing when there is nothing to read", async () => {
    for (const posts of [[], [{ id: "123", url: "nonsense", handle: null }]]) {
      const result = await fakeProvider.fetchPosts(CTX, { model: MODEL, today: TODAY, posts, maxTurns: 3 });
      expect(result.data).toMatchObject({ usable: false, unusableReason: "nothing_fetched", candidates: [], citations: [], toolCalls: [] });
    }
  });
});

describe("offline fetchProfile", () => {
  it("returns the profile alone, the same one a timeline request returns", async () => {
    const { data } = await fakeProvider.fetchProfile(CTX, { model: MODEL, today: TODAY, handle: "@demo_seo_cho" });
    const timeline = (await fakeProvider.fetchTimeline(CTX, timelineInput("demo_seo_cho"))).data;

    expect(data).toMatchObject({ usable: true, unusableReason: null, candidates: [], citations: [], searchCalls: 1, postsFetched: 0, usersFetched: 1 });
    expect(data.profile).toEqual(timeline.profile);
    expect(data.profile).toMatchObject({ handle: "demo_seo_cho", verifiedType: "none" });
    expect(Number(data.profile?.followers)).toBeLessThan(rules.smallAccountFollowers);
    expect(rows[0]).toMatchObject({ operation: "profile", status: "ok", users_fetched: 1, posts_fetched: 0 });
    expect(rows[0].fingerprint).toMatch(/^profile:[0-9a-f]{40}$/);
  });

  it("refuses a handle that cannot be one", async () => {
    const error = await failureOf(fakeProvider.fetchProfile(CTX, { model: MODEL, today: TODAY, handle: "" }));
    expect(error.kind).toBe("invalid_request");
    expect(error.callId).toBe(rows[0].id);
  });
});

/* ------------------------------------------------------------------------------------------------
 * What the qualification engine makes of it
 * ---------------------------------------------------------------------------------------------- */

describe("the offline world through the qualification engine", () => {
  it("lets a reliable baseline be computed for every author it shows", async () => {
    const found = gate((await fakeProvider.searchPosts(CTX, searchInput())).data).accepted;

    for (const handle of new Set(found.map((post) => post.handle))) {
      const known = await profileOf(handle);
      const { baseline, history } = known;
      expect(baseline.reliability).toBe("reliable");
      expect(baseline.sampleSize).toBe(history.length);
      expect(baseline.sampleSize).toBeGreaterThanOrEqual(12);
      expect(baseline.medianViews).toBeGreaterThan(0);
      expect(known.followers).toBeGreaterThan(0);
      // Measured against itself, the account's history holds no breakout: it is what is normal.
      for (const post of history) expect(assess(post, known).classification).not.toBe("verified_outlier");
    }
  });

  it("turns a few search results into true breakouts once their authors are profiled", async () => {
    const found = gate((await fakeProvider.searchPosts(CTX, searchInput())).data).accepted;
    const authors = new Map<string, Known>();
    for (const handle of new Set(found.map((post) => post.handle))) authors.set(handle, await profileOf(handle));

    const classed = found.map((post) => {
      const known = authors.get(post.handle) ?? null;
      return { post, followers: known?.followers ?? null, firstSight: assess(post, null), profiled: assess(post, known) };
    });

    // At first sight nothing is known about an author — no history and no follower count — so nothing
    // may be called a breakout, and nothing can be weighed against the size of its account.
    for (const { firstSight } of classed) {
      expect(firstSight.classification).not.toBe("verified_outlier");
      expect(firstSight.facts.followerReach).toBeNull();
      expect(firstSight.flags.smallAccount).toBe(false);
      expect(firstSight.flags.largeAccountUnverified).toBe(false);
    }
    // What looks promising asks for its author's history to be read.
    expect(classed.filter((entry) => entry.firstSight.flags.needsBaseline).length).toBeGreaterThanOrEqual(8);

    const breakouts = classed.filter((entry) => entry.profiled.classification === "verified_outlier");
    expect(breakouts.length).toBeGreaterThanOrEqual(2);
    expect(breakouts.length).toBeLessThan(found.length / 2);
    for (const { post, followers, firstSight, profiled } of breakouts) {
      // The strong reach was visible straight away; that it is a breakout only once the history was read.
      expect(firstSight.classification).toBe("high_performer");
      expect(firstSight.flags.needsBaseline).toBe(true);
      expect(profiled.facts.baselineReliability).toBe("reliable");
      expect(profiled.facts.outlierRatio).toBeGreaterThanOrEqual(rules.outlierMinRatio);
      expect(profiled.facts.outlierZ).toBeGreaterThanOrEqual(rules.outlierMinZ);
      expect(post.metrics.views).toBeGreaterThanOrEqual(rules.minMeaningfulViews);
      // Breakouts belong to mid-sized and small accounts: a large account's strong post is its normal.
      expect(followers).toBeLessThan(rules.largeAccountFollowers);
      expect(isProvenExample(profiled)).toBe(true);
    }

    // Large accounts are there with strong numbers. Unchecked, such a post passes for a proven example;
    // read against the account's own history it is simply what is normal there.
    const large = classed.filter((entry) => (entry.followers ?? 0) >= rules.largeAccountFollowers && entry.post.metrics.views !== null);
    expect(large.length).toBeGreaterThanOrEqual(3);
    for (const entry of large) {
      expect(entry.firstSight.classification).toBe("high_performer");
      expect(isProvenExample(entry.firstSight)).toBe(true);
      expect(entry.profiled.classification).toBe("high_performer");
      expect(entry.profiled.flags.typicalForAccount).toBe(true);
      expect(isProvenExample(entry.profiled)).toBe(false);
    }

    // Young posts from small accounts are early signals once the profile shows how few follow the
    // account: seen by more than twice its followers, well above its normal, yet short of a breakout.
    const early = classed.filter((entry) => entry.profiled.classification === "emerging");
    expect(early.length).toBeGreaterThanOrEqual(2);
    for (const { profiled } of early) {
      expect(profiled.flags.smallAccount).toBe(true);
      expect(profiled.facts.ageHours).toBeLessThanOrEqual(rules.emergingMaxAgeHours);
      expect(profiled.facts.outlierRatio).toBeGreaterThan(1);
      expect(profiled.facts.outlierRatio).toBeLessThan(rules.outlierMinRatio);
      expect(profiled.facts.followerReach).toBeGreaterThanOrEqual(rules.emergingMinFollowerReach);
    }
    // Before that, a post cannot be told from any other recent post of ordinary reach.
    expect(early.some((entry) => entry.firstSight.classification === "discussion")).toBe(true);

    // And most of the result is ordinary: neither a breakout nor an early signal.
    const ordinary = classed.filter((entry) => entry.profiled.classification !== "verified_outlier" && entry.profiled.classification !== "emerging");
    expect(ordinary.length).toBeGreaterThan(found.length / 2);
    expect(classed.some((entry) => entry.profiled.flags.viewsUnavailable)).toBe(true);
  });

  it("yields evidence of every kind for the writers: examples, early signals and discussion", async () => {
    const { posts, relevance, evidence } = await gather();

    expect(posts.length).toBeGreaterThanOrEqual(30);
    // The look-alikes were judged off topic and are not among the evidence.
    const offTopic = posts.filter((post) => (relevance.get(post.platformPostId) ?? 0) < 0.6);
    expect(offTopic.length).toBeGreaterThanOrEqual(3);
    expect(offTopic.every((post) => LOOKALIKE.test(post.handle))).toBe(true);
    expect(evidence.some((item) => LOOKALIKE.test(item.handle))).toBe(false);

    const roles = evidence.map((item) => item.role);
    expect(roles.filter((role) => role === "example").length).toBeGreaterThanOrEqual(3);
    expect(roles.filter((role) => role === "emerging").length).toBeGreaterThanOrEqual(1);
    expect(roles.filter((role) => role === "discussion").length).toBeGreaterThanOrEqual(5);
    expect(evidence.some((item) => item.classification === "verified_outlier")).toBe(true);
  });
});

/* ------------------------------------------------------------------------------------------------
 * Judgement
 * ---------------------------------------------------------------------------------------------- */

const JudgementSchema = z.strictObject({
  alias: z.string().regex(/^P\d{1,3}$/),
  relevance: z.number().min(0).max(1),
  reason: z.string().min(1),
  off_topic_kind: z.string().min(1).nullable(),
});

const AnalysisSchema = z.strictObject({
  alias: z.string().regex(/^P\d{1,3}$/),
  hook: z.string().min(1).nullable(),
  hook_type: z.string().min(1).nullable(),
  format: z.string().min(1).nullable(),
  angle: z.string().min(1).nullable(),
  emotion: z.string().min(1).nullable(),
  narrative: z.string().min(1).nullable(),
  content_type: z.string().min(1).nullable(),
  audience_signal: z.enum(["complaint", "question", "desire", "objection", "none"]).nullable(),
  controversy: z.number().min(0).max(1).nullable(),
  is_promotional: z.boolean().nullable(),
  summary: z.string().min(1).nullable(),
});

describe("offline judgeRelevance", () => {
  const judge = (posts: { alias: string; text: string }[], relevance: Brief["relevance"] = BRIEF.relevance) =>
    fakeProvider.judgeRelevance(CTX, { model: MODEL, objective: BRIEF.objective, topic: BRIEF.topic, relevance, posts });

  it("scores by a fixed keyword rule: look-alikes and promotions low, the subject high", async () => {
    const { data } = await judge([
      { alias: "P1", text: "Three technical SEO checks we run before every launch." },
      { alias: "P2", text: "Sowing my gardening seeds this weekend. #seo #ranking" },
      { alias: "P3", text: "GIVEAWAY: follow and repost to win a technical SEO audit." },
      { alias: "P4", text: "We are hiring. Unrelated to SEO, but that is where our followers are." },
      { alias: "P5", text: "Our site speed went from four seconds to one." },
      { alias: "P6", text: "Lovely weather for a bike ride today." },
      { alias: "P7", text: "Working notes, week 12: what I tried and what worked. #seo" },
      { alias: "P8", text: "Seoul is beautiful in the autumn." },
    ]);

    for (const judgement of data.judgements) conforms(JudgementSchema, judgement);
    const byAlias = new Map(data.judgements.map((judgement) => [judgement.alias, judgement]));
    const relevanceOf = (alias: string) => byAlias.get(alias)?.relevance ?? -1;

    expect(relevanceOf("P1")).toBeGreaterThanOrEqual(0.8);
    expect(byAlias.get("P1")?.off_topic_kind).toBeNull();
    // A subject the brief lists as a look-alike wins over the shared hashtag.
    expect(relevanceOf("P2")).toBeLessThanOrEqual(0.2);
    expect(byAlias.get("P2")).toMatchObject({ off_topic_kind: "different meaning of the word", reason: "About a look-alike subject: gardening seeds" });
    expect(relevanceOf("P3")).toBeLessThanOrEqual(0.2);
    expect(byAlias.get("P3")?.off_topic_kind).toBe("promotion");
    expect(relevanceOf("P4")).toBeLessThanOrEqual(0.2);
    // A listed sub-topic counts, a little less squarely than the subject itself.
    expect(relevanceOf("P5")).toBeGreaterThanOrEqual(0.65);
    expect(relevanceOf("P5")).toBeLessThanOrEqual(0.8);
    expect(relevanceOf("P6")).toBeLessThanOrEqual(0.35);
    expect(byAlias.get("P6")?.off_topic_kind).toBe("unrelated");
    // An account's ordinary posts carry the subject's hashtag.
    expect(relevanceOf("P7")).toBeGreaterThanOrEqual(0.8);
    // Whole words only: "Seoul" does not name the subject.
    expect(relevanceOf("P8")).toBeLessThanOrEqual(0.35);
  });

  it("judges each supplied alias once, gives the same verdict every time, and judges nothing when given nothing", async () => {
    const posts = [
      { alias: "P1", text: "A technical SEO teardown." },
      { alias: "P2", text: "Lovely weather today." },
      { alias: "P1", text: "The alias is already taken." },
    ];
    const first = await judge(posts);
    const again = await judge(posts);

    expect(first.data.judgements.map((judgement) => judgement.alias)).toEqual(["P1", "P2"]);
    expect(again.data).toEqual(first.data);

    const nothing = await judge([]);
    expect(nothing.data).toEqual({ judgements: [] });
    expect(rows).toHaveLength(3);
    expect(rows.every((row) => row.operation === "relevance" && row.status === "ok" && row.model === "fake")).toBe(true);
  });
});

describe("offline analysePosts", () => {
  it("returns one reading per supplied post in the contract's shape", async () => {
    const { data } = await fakeProvider.analysePosts(CTX, {
      model: MODEL,
      posts: [
        { alias: "P1", text: "Step by step: how we approach technical SEO on a brand-new project. Thread.", post_type: "original", media_type: "none" },
        { alias: "P2", text: "Why is technical SEO so confusing for beginners? Every guide says something different.", post_type: "reply", media_type: "none" },
        { alias: "P3", text: "Unpopular opinion: most technical SEO advice is a waste of time for a small business.", post_type: "quote", media_type: "image" },
        { alias: "P4", text: "I wish someone would explain technical SEO without assuming I have a whole team behind me.", post_type: "original", media_type: "none" },
        { alias: "P5", text: "GIVEAWAY: follow and repost to win.", post_type: "original", media_type: "video" },
        { alias: "P2", text: "The alias is already taken.", post_type: "original", media_type: "none" },
      ],
    });

    expect(data.analyses.map((analysis) => analysis.alias)).toEqual(["P1", "P2", "P3", "P4", "P5"]);
    for (const analysis of data.analyses) conforms(AnalysisSchema, analysis);
    const [howTo, question, opinion, wish, promo] = data.analyses;
    expect(howTo).toMatchObject({ hook_type: "how-to", format: "thread", content_type: "tutorial", audience_signal: "none", is_promotional: false });
    expect(question).toMatchObject({ hook_type: "question", audience_signal: "complaint", content_type: "question" });
    expect(opinion).toMatchObject({ hook_type: "contrarian", format: "image", content_type: "opinion" });
    expect(opinion.controversy).toBeGreaterThan(0.5);
    expect(howTo.controversy).toBeLessThan(0.5);
    expect(wish.audience_signal).toBe("desire");
    expect(promo).toMatchObject({ is_promotional: true, content_type: "promotion", format: "video" });

    expect((await fakeProvider.analysePosts(CTX, { model: MODEL, posts: [] })).data).toEqual({ analyses: [] });
  });
});

/* ------------------------------------------------------------------------------------------------
 * Planning
 * ---------------------------------------------------------------------------------------------- */

function planInput(overrides: Partial<PlanResearchInput> = {}): PlanResearchInput {
  return { model: MODEL, today: TODAY, question: "What is working in technical SEO right now?", defaultWindowDays: 14, maxAngles: 4, focus: null, previous: null, postUrl: null, mission: null, ...overrides };
}

const RefinementSchema = z.strictObject({ diagnosis: z.string().min(1), angles: z.array(AngleSchema), stop: z.boolean(), stop_reason: z.string().min(1).nullable() });

describe("offline planResearch", () => {
  it("returns a valid brief and distinct search angles", async () => {
    const { data } = await fakeProvider.planResearch(CTX, planInput());

    conforms(BriefSchema, data.brief);
    for (const item of data.angles) conforms(AngleSchema, item);
    expect(data.brief).toMatchObject({
      objective: "What is working in technical SEO right now?",
      mode: "discover_content",
      topic: { name: "Technical SEO" },
      window_days: 14,
      language: "en",
      wants: ["examples", "patterns", "opportunities"],
      handles: [],
      post_urls: [],
    });
    expect(data.brief.assumptions).toContain("Demo mode: the posts are generated samples, not live posts from X.");
    expect(data.angles.map((item) => [item.key, item.intent, item.lens])).toEqual([
      ["top-content", "top_content", null],
      ["lesser-known", "lesser_known", null],
      ["rising-content", "rising_content", null],
      ["audience-voice", "audience_voice", null],
    ]);
    for (const item of data.angles) {
      expect(item.queries.length).toBeGreaterThanOrEqual(1);
      expect(item.queries.join(" ")).toContain("Technical SEO");
    }
    expect((await fakeProvider.planResearch(CTX, planInput())).data).toEqual(data);
  });

  it.each([
    ["What trends are emerging in email deliverability this month?", "trend_scan", "Email Deliverability", 30, "rising_content"],
    ["What are people asking about cold outreach?", "audience_voice", "Cold Outreach", 14, "audience_voice"],
    ["Who should I follow for local SEO?", "creator_scan", "Local SEO", 14, "creators"],
    ["Tell me about podcast growth this week", "general", "Podcast Growth", 7, "top_content"],
  ] as const)("reads the question %s", async (question, mode, subject, windowDays, firstIntent) => {
    const { data } = await fakeProvider.planResearch(CTX, planInput({ question, maxAngles: 12 }));

    conforms(BriefSchema, data.brief);
    expect(data.brief).toMatchObject({ mode, topic: { name: subject }, window_days: windowDays });
    expect(data.angles[0].intent).toBe(firstIntent);
    // Every angle is a different way of searching.
    expect(new Set(data.angles.map((item) => item.key)).size).toBe(data.angles.length);
    expect(new Set(data.angles.map((item) => item.intent)).size).toBe(data.angles.length);
    expect(data.angles).toHaveLength(7);
  });

  it("starts with the accounts or the post the customer named", async () => {
    const named = await fakeProvider.planResearch(CTX, planInput({ question: "What is @demo_seo_ana doing well on technical SEO?" }));
    expect(named.data.brief.handles).toEqual(["demo_seo_ana"]);
    expect(named.data.angles[0]).toMatchObject({ key: "named-accounts", intent: "specific", allow_handles: ["demo_seo_ana"], exclude_handles: [] });
    expect(named.data.angles.slice(1).every((item) => item.allow_handles.length === 0)).toBe(true);

    const postUrl = `https://x.com/demo_seo_ben/status/${String(((BigInt(NOW.getTime() - 3 * DAY) - 1288834974657n) << 22n) + 5n)}`;
    const post = await fakeProvider.planResearch(CTX, planInput({ question: "Why did this post do so well?", postUrl }));
    conforms(BriefSchema, post.data.brief);
    expect(post.data.brief).toMatchObject({ mode: "post_investigation", post_urls: [postUrl] });
    expect(post.data.angles[0]).toMatchObject({ key: "the-post", intent: "specific", allow_handles: ["demo_seo_ben"], queries: [postUrl] });
  });

  it("keeps the subject of the conversation when the question continues it", async () => {
    const previous = { brief: { ...BRIEF, audience: "Shop owners", language: "de" }, summary: "Teardowns did best." };
    const { data } = await fakeProvider.planResearch(CTX, planInput({ question: "And what about this week?", previous }));

    conforms(BriefSchema, data.brief);
    expect(data.brief).toMatchObject({ topic: BRIEF.topic, relevance: BRIEF.relevance, audience: "Shop owners", language: "de", window_days: 7 });
    expect(data.angles.every((item) => item.purpose.includes("Technical SEO"))).toBe(true);
  });

  it("plans background research for a fixed subject, one angle per requested kind of search", async () => {
    const mission: PlanResearchInput["mission"] = {
      topic: { name: "Email deliverability", description: "Getting email into the inbox.", scope: "Posts about inbox placement.", include: ["spam filters"], exclude: ["postal delivery"] },
      intents: ["top_content", "audience_voice", "debate"],
      lensByIntent: { top_content: "standouts", audience_voice: "voices", debate: "debates" },
      knownQueries: ["inbox placement tips"],
    };
    const { data } = await fakeProvider.planResearch({ origin: "agent", lens: "standouts" }, planInput({ question: "Background scan mentioning @demo_seo_ana", mission, maxAngles: 6 }));

    conforms(BriefSchema, data.brief);
    for (const item of data.angles) conforms(AngleSchema, item);
    expect(data.brief).toMatchObject({
      mode: "general",
      topic: { name: "Email deliverability", description: "Getting email into the inbox." },
      relevance: { scope: "Posts about inbox placement.", include: ["spam filters"], exclude: ["postal delivery"] },
      handles: [],
    });
    expect(data.angles.map((item) => [item.intent, item.lens])).toEqual([
      ["top_content", "standouts"],
      ["audience_voice", "voices"],
      ["debate", "debates"],
    ]);
    // Phrasing that worked before is used again.
    expect(data.angles[0].queries).toEqual(["inbox placement tips"]);
    expect(rows[0]).toMatchObject({ operation: "plan", origin: "agent", lens: "standouts", model: "fake" });
  });

  it("plans no more angles than allowed", async () => {
    for (const maxAngles of [1, 3, 12, 50]) {
      const { data } = await fakeProvider.planResearch(CTX, planInput({ maxAngles }));
      expect(data.angles).toHaveLength(Math.min(maxAngles, 7));
    }
  });
});

describe("offline planRefinement", () => {
  const memory = (overrides: Partial<AngleMemory>): AngleMemory => ({
    key: "top-content",
    round: 1,
    purpose: "Technical SEO posts that performed strongly",
    intent: "top_content",
    queries: ['"Technical SEO" min_faves:200 -is:retweet'],
    status: "done",
    found: 12,
    onTopic: 9,
    proven: 1,
    emerging: 1,
    offTopicReasons: ["promotion"],
    dominantHandles: ["demo_seo_ana", "@demo_seo_fay"],
    leads: { next_queries: [], related_topics: [], creators: [] },
    notes: "",
    ...overrides,
  });
  const tally = { relevant: 20, proven: 1, provenCreators: 1, emerging: 1, discussions: 8 };

  it("tries angles that were not used yet, with new wording, past the accounts that dominated", async () => {
    const used = [memory({}), memory({ key: "audience-voice", intent: "audience_voice", dominantHandles: [] })];
    const { data } = await fakeProvider.planRefinement(CTX, { model: MODEL, today: TODAY, brief: BRIEF, maxAngles: 2, memory: used, gaps: ["Only one proven example was found."], tally, roundsLeft: 2 });

    conforms(RefinementSchema, data);
    expect(data.stop).toBe(false);
    expect(data.stop_reason).toBeNull();
    expect(data.diagnosis).toMatch(/^Only one proven example was found\./);
    expect(data.angles.map((item) => [item.key, item.intent])).toEqual([
      ["rising-content-r2", "rising_content"],
      ["lesser-known-r2", "lesser_known"],
    ]);
    for (const item of data.angles) {
      expect(item.exclude_handles).toEqual(["demo_seo_ana", "demo_seo_fay"]);
      expect(item.allow_handles).toEqual([]);
      expect(item.queries.every((query) => query.endsWith(" -filter:links"))).toBe(true);
      // Not a search that has already been run.
      for (const earlier of used) expect(item.queries).not.toEqual(earlier.queries);
    }
  });

  it("stops when no round is left or the angles are used up", async () => {
    const input = { model: MODEL, today: TODAY, brief: BRIEF, maxAngles: 3, gaps: [], tally };
    const noRounds = await fakeProvider.planRefinement(CTX, { ...input, memory: [memory({})], roundsLeft: 0 });
    const twoRounds = await fakeProvider.planRefinement(CTX, { ...input, memory: [memory({}), memory({ key: "adjacent-r2", round: 2, intent: "adjacent" })], roundsLeft: 1 });

    for (const { data } of [noRounds, twoRounds]) {
      conforms(RefinementSchema, data);
      expect(data).toMatchObject({ stop: true, angles: [], stop_reason: "Further searching is unlikely to add stronger examples." });
    }
  });
});

/* ------------------------------------------------------------------------------------------------
 * Writing
 * ---------------------------------------------------------------------------------------------- */

const Text = z.string().min(1);
const PostRefs = z.array(z.string().regex(/^P\d{1,3}$/));
const Cited = PostRefs.min(1).max(8);

const LensSchema = z.discriminatedUnion("lens", [
  z.strictObject({ lens: z.literal("standouts"), items: z.array(z.strictObject({ alias: z.string().regex(/^P\d{1,3}$/), title: Text.max(140), takeaway: Text })) }),
  z.strictObject({ lens: z.literal("momentum"), themes: z.array(z.strictObject({ name: Text.max(120), description: Text, evidence: Cited })) }),
  z.strictObject({ lens: z.literal("voices"), insights: z.array(z.strictObject({ title: Text.max(140), insight: Text, kind: z.enum(["frustration", "question", "desire", "objection", "belief"]), evidence: Cited })) }),
  z.strictObject({ lens: z.literal("debates"), debates: z.array(z.strictObject({ topic: Text.max(160), positions: z.array(Text).min(2).max(4), evidence: Cited })) }),
  z.strictObject({ lens: z.literal("creators"), creators: z.array(z.strictObject({ handle: Text, why: Text, evidence: Cited })) }),
  z.strictObject({ lens: z.literal("patterns"), patterns: z.array(z.strictObject({ name: Text.max(120), kind: PatternKindSchema, observed: Text, interpretation: Text, evidence: Cited })) }),
  z.strictObject({
    lens: z.literal("opportunities"),
    opportunities: z.array(z.strictObject({ title: Text.max(140), topic: Text, hook: Text, format: Text, audience: Text, why: Text, original_angle: Text, evidence: Cited })),
  }),
]);

const RouteSchema = z.strictObject({
  route: z.enum(["answer", "research", "content"]),
  reason: Text,
  research_question: Text.nullable(),
  content: z.strictObject({ kind: DraftKindSchema, platform: DraftPlatformSchema, request: Text, count: z.number().int().min(1).max(31).nullable() }).nullable(),
});

const AnswerSchema = z.strictObject({ text: Text, evidence: PostRefs.max(12), followups: z.array(Text.max(200)).max(5), needs_research: z.boolean() });

const ContentSchema = z.strictObject({ title: Text.max(120), items: z.array(DraftItemSchema).min(1).max(31), rationale: Text });

const TopicsSchema = z.strictObject({
  topics: z.array(z.strictObject({ name: Text.max(80), description: z.string(), scope: Text, include: z.array(Text), exclude: z.array(Text) })),
  focus_summary: Text,
});

const FindingRefs = z.array(z.string().regex(/^F\d{1,3}$/));
const BriefingSchema = z.strictObject({
  headline: Text,
  know: z.array(z.strictObject({ finding: z.string().regex(/^F\d{1,3}$/), line: Text })),
  create: z.array(z.strictObject({ title: Text.max(140), idea: Text, hook: Text, format: Text, findings: FindingRefs.min(1) })),
});

const GradeSchema = z.strictObject({
  headline: Text.max(160),
  summary: Text,
  what_works: z.array(z.strictObject({ observation: Text, evidence: Cited })),
  strengths: z.array(z.strictObject({ point: Text, evidence: PostRefs })),
  improvements: z.array(z.strictObject({ point: Text, evidence: PostRefs })),
  themes: z.array(Text),
  recommendations: z.array(Text),
});

const TALLY = { relevant: 30, breakouts: 4, highPerformers: 2, emerging: 2, discussions: 12, provenCreators: 4 };

describe("offline writeReport", () => {
  it("writes a valid report draft that rests only on the supplied posts", async () => {
    const { evidence } = await gather();
    rows = [];
    const result = await fakeProvider.writeReport(CTX, { model: MODEL, today: TODAY, brief: BRIEF, evidence, tally: TALLY, caveats: ["Only two weeks were examined."], focus: null });
    const draft = result.data;

    conforms(ReportDraftSchema, draft);
    const all = evidence.map((item) => item.alias);
    const proof = evidence.filter((item) => item.role !== "discussion").map((item) => item.alias);
    expectSubset(referencesIn(draft), all);

    // Every section has something in it, and every item names the posts it rests on.
    for (const section of [draft.key_findings, draft.patterns, draft.opportunities, draft.creators]) {
      expect(section.length).toBeGreaterThanOrEqual(1);
      for (const item of section) {
        expect(item.evidence.length).toBeGreaterThanOrEqual(1);
        // What performs is shown by examples and early signals, never by ordinary discussion.
        expectSubset(item.evidence, proof);
      }
    }
    for (const section of [draft.audience, draft.debates]) {
      expect(section.length).toBeGreaterThanOrEqual(1);
      for (const item of section) expect(item.evidence.length).toBeGreaterThanOrEqual(1);
    }
    for (const trend of draft.trends) expectSubset(trend.evidence, proof);
    expectSubset(draft.creators.map((creator) => creator.handle), evidence.map((item) => item.handle));

    // A pattern is only named when more than one creator shows it.
    for (const pattern of draft.patterns) {
      const creators = new Set(pattern.evidence.map((alias) => evidence.find((item) => item.alias === alias)?.handle));
      expect(creators.size).toBeGreaterThanOrEqual(2);
    }
    // No number in the writing that the evidence does not hold: the writer quotes none at all.
    expect(JSON.stringify({ ...draft, limitations: [] }).replace(/\[P\d+\]|"P\d+"/g, "")).not.toMatch(/\d/);
    expect(draft.limitations).toEqual(["Only two weeks were examined.", "Demo mode: this report was written by the built-in test provider from generated sample posts, not from live posts on X."]);
    expect(draft.headline).toBe("What is working in Technical SEO right now");
    expect(draft.followups.length).toBeGreaterThanOrEqual(1);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: result.callId, operation: "synthesis", model: "fake", status: "ok", cost_usd: 0, cost_source: "unknown" });
    expect((await fakeProvider.writeReport(CTX, { model: MODEL, today: TODAY, brief: BRIEF, evidence, tally: TALLY, caveats: ["Only two weeks were examined."], focus: "A different customer." })).data).toEqual(draft);
  });

  it("says plainly that nothing was found when there is no evidence", async () => {
    const { data } = await fakeProvider.writeReport(CTX, { model: MODEL, today: TODAY, brief: BRIEF, evidence: [], tally: { relevant: 0, breakouts: 0, highPerformers: 0, emerging: 0, discussions: 0, provenCreators: 0 }, caveats: [], focus: null });

    conforms(ReportDraftSchema, data);
    expect(data).toMatchObject({ key_findings: [], patterns: [], trends: [], audience: [], debates: [], opportunities: [], creators: [] });
    expect(data.headline).toBe("No usable posts on Technical SEO in this window");
    expect(data.answer).toBe("The research found no usable posts on Technical SEO in this window, so there is nothing to report yet.");
  });

  it("claims no proof from discussion alone", async () => {
    const { evidence } = await gather();
    const talk = evidence.filter((item) => item.role === "discussion").slice(0, 6);
    expect(talk.length).toBeGreaterThanOrEqual(3);

    const { data } = await fakeProvider.writeReport(CTX, { model: MODEL, today: TODAY, brief: BRIEF, evidence: talk, tally: TALLY, caveats: [], focus: null });

    conforms(ReportDraftSchema, data);
    expect(data).toMatchObject({ key_findings: [], patterns: [], trends: [], opportunities: [], creators: [] });
    expect(data.audience.length).toBeGreaterThanOrEqual(1);
    expect(data.answer).toContain("none of them is a proven example of what performs");
    expectSubset(referencesIn(data), talk.map((item) => item.alias));
  });
});

describe("offline analyseLens", () => {
  it.each(LENSES)("returns valid %s findings that cite only the posts that lens may cite", async (lens) => {
    const { evidence } = await gather();
    rows = [];
    const result = await fakeProvider.analyseLens({ origin: "agent" }, { model: MODEL, today: TODAY, lens, topic: BRIEF.topic, evidence, context: null, max: 5 });
    const draft = result.data;

    conforms(LensSchema, draft);
    expect(draft.lens).toBe(lens);
    const all = evidence.map((item) => item.alias);
    const proof = evidence.filter((item) => item.role !== "discussion").map((item) => item.alias);
    const examples = evidence.filter((item) => item.role === "example").map((item) => item.alias);
    const permitted = lens === "standouts" ? examples : lens === "voices" || lens === "debates" || lens === "opportunities" ? all : proof;
    expectSubset(referencesIn(draft), permitted);

    const items = Object.values(draft).find((value): value is unknown[] => Array.isArray(value)) ?? [];
    expect(items.length).toBeGreaterThanOrEqual(1);
    expect(items.length).toBeLessThanOrEqual(5);
    expect(rows[0]).toMatchObject({ operation: "lens", lens, origin: "agent", model: "fake" });

    // With nothing to look at, a lens finds nothing.
    const empty = (await fakeProvider.analyseLens(CTX, { model: MODEL, today: TODAY, lens, topic: BRIEF.topic, evidence: [], context: null, max: 5 })).data;
    conforms(LensSchema, empty);
    expect(Object.values(empty).find((value) => Array.isArray(value))).toEqual([]);
  });

  it("returns no more findings than were asked for", async () => {
    const { evidence } = await gather();
    for (const lens of ["standouts", "creators", "opportunities"] as const) {
      const { data } = await fakeProvider.analyseLens(CTX, { model: MODEL, today: TODAY, lens, topic: BRIEF.topic, evidence, context: null, max: 1 });
      expect(Object.values(data).find((value) => Array.isArray(value))).toHaveLength(1);
    }
  });
});

describe("offline routeMessage", () => {
  const route = async (message: string, hasReport = true) => {
    const { data } = await fakeProvider.routeMessage(CTX, { model: MODEL, message, context: { brief: BRIEF, summary: "Teardowns did best.", evidenceIndex: [], hasReport } });
    conforms(RouteSchema, data);
    return data;
  };

  it("sends requests for writing to content, with what was asked for", async () => {
    expect(await route("Write me a thread about this for LinkedIn")).toEqual({
      route: "content",
      reason: "The message asks for something to be written.",
      research_question: null,
      content: { kind: "thread", platform: "linkedin", request: "Write me a thread about this for LinkedIn", count: null },
    });
    expect((await route("Give me 5 hooks")).content).toEqual({ kind: "hooks", platform: "any", request: "Give me 5 hooks", count: 5 });
    // A thread is a format; Threads, named as the place to post, is a platform.
    expect((await route("write 3 threads")).content).toMatchObject({ kind: "thread", platform: "any", count: 3 });
    expect((await route("Turn this into threads for X")).content).toMatchObject({ kind: "thread", platform: "x" });
    expect((await route("Draft a post for Threads")).content).toMatchObject({ kind: "post", platform: "threads" });
    expect((await route("Write a thread to post on Threads")).content).toMatchObject({ kind: "thread", platform: "threads" });
    expect((await route("Make a content calendar for Instagram")).content).toMatchObject({ kind: "calendar", platform: "instagram" });
  });

  it("answers from the evidence in hand, and asks for research when it is not enough", async () => {
    expect(await route("Why did the first one work?")).toEqual({ route: "answer", reason: "The evidence already gathered covers this.", research_question: null, content: null });
    expect(await route("What about email marketing?")).toMatchObject({ route: "research", research_question: "What about email marketing? (about Technical SEO)", content: null });
    expect(await route("Why did the first one work?", false)).toMatchObject({ route: "research", reason: "There is no research to answer from yet.", content: null });
  });
});

describe("offline answerFollowUp", () => {
  it("answers from the supplied posts and names the ones it relies on", async () => {
    const { evidence } = await gather();
    const { data } = await fakeProvider.answerFollowUp(CTX, { model: MODEL, today: TODAY, message: "Which of these should I learn from?", brief: BRIEF, summary: "", evidence, history: [], focus: null });

    conforms(AnswerSchema, data);
    expect(data.needs_research).toBe(false);
    expect(data.evidence.length).toBeGreaterThanOrEqual(1);
    expectSubset(referencesIn(data), evidence.map((item) => item.alias));
    // What the text cites is what the answer lists.
    expect([...referencesIn({ text: data.text })].sort()).toEqual([...data.evidence].sort());
    // It leans on proof, from different creators.
    const used = data.evidence.map((alias) => evidence.find((item) => item.alias === alias));
    expect(used.every((item) => item?.role !== "discussion")).toBe(true);
    expect(new Set(used.map((item) => item?.handle)).size).toBe(used.length);
  });

  it("asks for research when it was given no posts", async () => {
    const { data } = await fakeProvider.answerFollowUp(CTX, { model: MODEL, today: TODAY, message: "Which of these should I learn from?", brief: null, summary: "", evidence: [], history: [], focus: null });
    conforms(AnswerSchema, data);
    expect(data).toMatchObject({ evidence: [], needs_research: true });
  });
});

describe("offline writeContent", () => {
  it.each(DraftKindSchema.options)("writes the requested number of valid %s drafts", async (kind) => {
    const { evidence } = await gather();
    const input = { model: MODEL, today: TODAY, request: "Something I can post about technical SEO", kind, platform: "x" as const, count: 4, brief: BRIEF, insights: "Teardowns did best.", evidence: evidence.slice(0, 6), focus: null, avoid: [] };
    const { data } = await fakeProvider.writeContent(CTX, input);

    conforms(ContentSchema, data);
    expect(data.items).toHaveLength(4);
    expect(new Set(data.items.map((item) => item.label)).size).toBe(4);
    expect(new Set(data.items.map((item) => item.body)).size).toBe(4);
    for (const item of data.items) {
      expect(item.evidence).toHaveLength(1);
      // New wording: no draft repeats a source post.
      for (const source of evidence) expect(item.body).not.toContain(source.text);
    }
    expectSubset(referencesIn(data), input.evidence.map((item) => item.alias));
    expect(data.title).toContain("Technical SEO");
    expect((await fakeProvider.writeContent(CTX, input)).data).toEqual(data);
  });

  it("labels a calendar by day and a thread by position", async () => {
    const base = { model: MODEL, today: TODAY, request: "Plan my week", platform: "any" as const, brief: BRIEF, insights: "", evidence: [], focus: null, avoid: [] };
    const week = (await fakeProvider.writeContent(CTX, { ...base, kind: "calendar", count: 7 })).data;
    expect(week.items.map((item) => item.label)).toEqual(["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]);
    const month = (await fakeProvider.writeContent(CTX, { ...base, kind: "calendar", count: 99 })).data;
    expect(month.items).toHaveLength(31);
    expect(month.items[30].label).toBe("Day 31");

    const thread = (await fakeProvider.writeContent(CTX, { ...base, kind: "thread", count: 5 })).data;
    expect(thread.items.map((item) => item.label)).toEqual(["1", "2", "3", "4", "5"]);
    expect(thread.items[0].body).toMatch(/A short thread\.$/);
    expect(thread.items[4].body).toBe("That is the whole approach to Technical SEO. Which part would you try first?");
    // Without research to build on, the drafts cite nothing and say so.
    expect(thread.items.every((item) => item.evidence.length === 0)).toBe(true);
    expect(thread.rationale).toBe("The drafts follow the request; there was no research evidence to build on.");
    expect((await fakeProvider.writeContent(CTX, { ...base, kind: "post", count: 0 })).data.items).toHaveLength(1);
  });

  it("does not repeat drafts that were already rejected", async () => {
    const input = { model: MODEL, today: TODAY, request: "Posts about technical SEO", kind: "post" as const, platform: "x" as const, count: 3, brief: BRIEF, insights: "", evidence: [], focus: null, avoid: [] as string[] };
    const first = (await fakeProvider.writeContent(CTX, input)).data.items.map((item) => item.body);
    const second = (await fakeProvider.writeContent(CTX, { ...input, avoid: first })).data.items.map((item) => item.body);

    expect(second).toHaveLength(3);
    expect(second.filter((body) => first.includes(body))).toEqual([]);
  });
});

describe("offline resolveTopics", () => {
  it("turns free text into subjects with a relevance definition each", async () => {
    const { data } = await fakeProvider.resolveTopics(CTX, { model: MODEL, text: "technical SEO, email deliverability and cold outreach", max: 5 });

    conforms(TopicsSchema, data);
    expect(data.topics.map((topic) => topic.name)).toEqual(["Technical SEO", "Email Deliverability", "Cold Outreach"]);
    for (const topic of data.topics) {
      expect(topic.scope).toContain(topic.name);
      expect(topic.include.length).toBeGreaterThanOrEqual(1);
      expect(topic.exclude.length).toBeGreaterThanOrEqual(1);
    }
    expect(data.focus_summary).toBe("Follows Technical SEO, Email Deliverability, Cold Outreach.");
    expect((await fakeProvider.resolveTopics(CTX, { model: MODEL, text: "technical SEO, email deliverability and cold outreach", max: 2 })).data.topics).toHaveLength(2);
  });

  it("returns no subject rather than a guess when the text names none", async () => {
    const { data } = await fakeProvider.resolveTopics(CTX, { model: MODEL, text: "???", max: 5 });
    conforms(TopicsSchema, data);
    expect(data).toEqual({ topics: [], focus_summary: "The text names no clear subject to follow." });
  });
});

describe("offline writeBrief", () => {
  const findings: WriteBriefInput["findings"] = [
    { alias: "F1", kind: "standout", topic: "Technical SEO", title: "A teardown that travelled", summary: "One post far above its author's usual.", isNew: false },
    { alias: "F2", kind: "voice", topic: "Technical SEO", title: "Beginners ask where to start", summary: "Several people asked the same question.", isNew: true },
    { alias: "F3", kind: "debate", topic: "Email deliverability", title: "Is warming up still needed", summary: "Opinions divide.", isNew: true },
    { alias: "F2", kind: "voice", topic: "Technical SEO", title: "The alias is already taken", summary: "", isNew: true },
  ];

  it("chooses from the supplied findings, new ones first", async () => {
    const { data } = await fakeProvider.writeBrief(CTX, { model: MODEL, today: TODAY, focus: null, findings });

    conforms(BriefingSchema, data);
    expect(data.know.map((item) => item.finding)).toEqual(["F2", "F3", "F1"]);
    expect(data.create.map((item) => item.findings)).toEqual([["F2"], ["F3"]]);
    expect(data.headline).toBe("Start with Beginners ask where to start in Technical SEO.");
    expect(data.know[0].line).toContain("new today");
    expect(data.know[2].line).toContain("still holding");
    expectSubset(referencesIn(data), ["F1", "F2", "F3"]);
  });

  it("refuses to write a briefing about nothing", async () => {
    const error = await failureOf(fakeProvider.writeBrief(CTX, { model: MODEL, today: TODAY, focus: null, findings: [] }));
    expect(error.kind).toBe("invalid_request");
    expect(error.callId).toBe(rows[0].id);
    expect(rows[0]).toMatchObject({ operation: "brief", status: "rejected", error_code: "invalid_input" });
  });
});

describe("offline gradeCreator", () => {
  const profile = { display_name: "Demo Ben", bio: null, followers: 30_000 };

  it("writes a creator report that cites only the account's supplied posts", async () => {
    const { evidence } = await gather();
    const { data } = await fakeProvider.gradeCreator(CTX, { model: MODEL, today: TODAY, handle: "@demo_seo_ben", profile, stats: { median_views: 3200 }, evidence: evidence.slice(0, 8) });

    conforms(GradeSchema, data);
    expect(data.headline).toBe("@demo_seo_ben: steady output, a few clear standouts");
    expect(data.what_works).toHaveLength(1);
    expectSubset(referencesIn(data), evidence.slice(0, 8).map((item) => item.alias));
    expect(data.recommendations.length).toBeGreaterThanOrEqual(1);
  });

  it("says nothing about what works when there are no measured posts", async () => {
    const { data } = await fakeProvider.gradeCreator(CTX, { model: MODEL, today: TODAY, handle: "demo_seo_ben", profile, stats: {}, evidence: [] });

    conforms(GradeSchema, data);
    expect(data.what_works).toEqual([]);
    expect(data.themes).toEqual([]);
    expect(data.summary).toContain("There are no measured posts for @demo_seo_ben yet");
    expect([...referencesIn(data)]).toEqual([]);
  });

  it("refuses a handle that cannot be one", async () => {
    const error = await failureOf(fakeProvider.gradeCreator(CTX, { model: MODEL, today: TODAY, handle: "not a handle!", profile, stats: {}, evidence: [] }));
    expect(error.kind).toBe("invalid_request");
    expect(rows[0]).toMatchObject({ operation: "grade", status: "rejected", error_code: "invalid_input" });
  });
});

/* ------------------------------------------------------------------------------------------------
 * The ledger, the delay and the clock
 * ---------------------------------------------------------------------------------------------- */

/** One request of every kind. */
async function everyOperation(ctx: CallContext): Promise<{ operation: string; result: OpResult<unknown> }[]> {
  const evidence: EvidenceItem[] = [];
  const posts = [{ alias: "P1", text: "A technical SEO teardown." }];
  return [
    { operation: "plan", result: await fakeProvider.planResearch(ctx, planInput()) },
    { operation: "refine", result: await fakeProvider.planRefinement(ctx, { model: MODEL, today: TODAY, brief: BRIEF, maxAngles: 2, memory: [], gaps: [], tally: { relevant: 0, proven: 0, provenCreators: 0, emerging: 0, discussions: 0 }, roundsLeft: 2 }) },
    { operation: "search", result: await fakeProvider.searchPosts(ctx, searchInput()) },
    { operation: "baseline", result: await fakeProvider.fetchTimeline(ctx, timelineInput("demo_seo_ben")) },
    { operation: "refresh", result: await fakeProvider.fetchPosts(ctx, { model: MODEL, today: TODAY, posts: [], maxTurns: 2 }) },
    { operation: "profile", result: await fakeProvider.fetchProfile(ctx, { model: MODEL, today: TODAY, handle: "demo_seo_ben" }) },
    { operation: "relevance", result: await fakeProvider.judgeRelevance(ctx, { model: MODEL, objective: BRIEF.objective, topic: BRIEF.topic, relevance: BRIEF.relevance, posts }) },
    { operation: "analysis", result: await fakeProvider.analysePosts(ctx, { model: MODEL, posts: [{ ...posts[0], post_type: "original", media_type: "none" }] }) },
    { operation: "synthesis", result: await fakeProvider.writeReport(ctx, { model: MODEL, today: TODAY, brief: BRIEF, evidence, tally: TALLY, caveats: [], focus: PRIVATE_OBJECTIVE }) },
    { operation: "route", result: await fakeProvider.routeMessage(ctx, { model: MODEL, message: "Why did the first one work?", context: { brief: BRIEF, summary: "", evidenceIndex: [], hasReport: true } }) },
    { operation: "answer", result: await fakeProvider.answerFollowUp(ctx, { model: MODEL, today: TODAY, message: "Why?", brief: BRIEF, summary: "", evidence, history: [], focus: null }) },
    { operation: "content", result: await fakeProvider.writeContent(ctx, { model: MODEL, today: TODAY, request: "A post", kind: "post", platform: "x", count: 2, brief: BRIEF, insights: "", evidence, focus: null, avoid: [] }) },
    { operation: "topics", result: await fakeProvider.resolveTopics(ctx, { model: MODEL, text: "technical SEO", max: 3 }) },
    { operation: "lens", result: await fakeProvider.analyseLens(ctx, { model: MODEL, today: TODAY, lens: "voices", topic: BRIEF.topic, evidence, context: null, max: 3 }) },
    { operation: "brief", result: await fakeProvider.writeBrief(ctx, { model: MODEL, today: TODAY, focus: null, findings: [{ alias: "F1", kind: "standout", topic: "Technical SEO", title: "A teardown", summary: "", isNew: true }] }) },
    { operation: "grade", result: await fakeProvider.gradeCreator(ctx, { model: MODEL, today: TODAY, handle: "demo_seo_ben", profile: { display_name: null, bio: null, followers: null }, stats: {}, evidence }) },
    { operation: "probe", result: await fakeProbe(ctx, MODEL) },
  ];
}

describe("offline provider bookkeeping", () => {
  it("writes exactly one ledger row per request: model fake, cost 0, cost source unknown", async () => {
    const calls = await everyOperation(CTX);

    expect(rows).toHaveLength(calls.length);
    expect(rows.map((row) => row.operation)).toEqual(calls.map((call) => call.operation));
    calls.forEach(({ result }, index) => {
      const row = rows[index];
      expect(result.callId).toBe(row.id);
      expect(result.callId).toMatch(UUID);
      expect(result).toMatchObject({ costUsd: 0, costSource: "unknown", model: FAKE_MODEL });
      expect(result.durationMs).toBeGreaterThanOrEqual(0);
      expect(row).toMatchObject({
        model: "fake",
        origin: "system",
        user_id: CTX.userId,
        run_id: CTX.runId,
        job_id: null,
        status: "ok",
        http_status: null,
        error_code: null,
        error_message: null,
        input_tokens: null,
        cached_input_tokens: null,
        output_tokens: null,
        reasoning_tokens: null,
        cost_usd: 0,
        cost_ticks: null,
        cost_source: "unknown",
        response_id: null,
      });
    });
    expect(new Set(rows.map((row) => row.id)).size).toBe(rows.length);
    expect(FAKE_MODEL).toBe("fake");

    // The question, the brief and the customer's business never reach the ledger or the log.
    expect(JSON.stringify(rows)).not.toContain("OBJECTIVE-7731");
    expect(JSON.stringify(rows)).not.toContain("What is working");
    expect(vi.mocked(logEvent)).not.toHaveBeenCalled();
  });

  it("records what a search used, under the same identity the real provider records", async () => {
    const result = await fakeProvider.searchPosts({ ...CTX, origin: "agent" }, searchInput({ angle: angle({ lens: "standouts" }), maxPosts: 15 }));

    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      id: result.callId,
      model: "fake",
      operation: "search",
      origin: "agent",
      lens: "standouts",
      user_id: CTX.userId,
      run_id: CTX.runId,
      job_id: null,
      status: "ok",
      http_status: null,
      error_code: null,
      error_message: null,
      duration_ms: rows[0].duration_ms,
      input_tokens: null,
      cached_input_tokens: null,
      output_tokens: null,
      reasoning_tokens: null,
      search_calls: 3,
      posts_fetched: 15,
      users_fetched: 0,
      tool_calls: result.data.toolCalls,
      cost_usd: 0,
      cost_ticks: null,
      cost_source: "unknown",
      fingerprint: searchFingerprint({ topic: "Technical SEO", intent: "top_content", queries: ['"technical seo" teardown', "site speed audit"], fromDate: "2026-11-27", toDate: "2026-12-10", allowHandles: [], excludeHandles: [], language: "en" }),
      response_id: null,
    });
    expect(Number.isInteger(rows[0].duration_ms)).toBe(true);

    // The caller's own lens wins over the angle's.
    await fakeProvider.searchPosts({ origin: "agent", lens: "momentum" }, searchInput({ angle: angle({ lens: "standouts" }) }));
    expect(rows[1]).toMatchObject({ lens: "momentum", user_id: null, run_id: null });
  });

  it("takes every choice from the request, never from a random source", async () => {
    const random = vi.spyOn(Math, "random");

    const first = await everyOperation(CTX);
    const second = await everyOperation({ origin: "user" });

    expect(random).not.toHaveBeenCalled();
    expect(second.map((call) => call.result.data)).toEqual(first.map((call) => call.result.data));
  });

  it("answers the health probe at once and for free", async () => {
    const result = await fakeProbe({ origin: "admin" }, "grok-4.7");
    expect(result).toMatchObject({ data: { reply: "ok" }, costUsd: 0, costSource: "unknown", model: "fake" });
    expect(rows[0]).toMatchObject({ id: result.callId, operation: "probe", origin: "admin", status: "ok", fingerprint: null });
  });

  it("simulates a short delay of 50 to 200 ms, fixed per request", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    // The defaults: delay on, and the real clock (which the fake timers drive here).
    configureFake();

    const durations: number[] = [];
    for (const handle of ["demo_seo_ana", "demo_seo_ben", "demo_seo_cho", "demo_seo_dev", "demo_seo_eli", "demo_seo_ana"]) {
      let settled = false;
      const pending = fakeProvider.fetchProfile(CTX, { model: MODEL, today: TODAY, handle }).then((result) => {
        settled = true;
        return result;
      });
      await vi.advanceTimersByTimeAsync(49);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(151);
      expect(settled).toBe(true);
      const result = await pending;
      durations.push(result.durationMs);
      expect(result.durationMs).toBeGreaterThanOrEqual(50);
      expect(result.durationMs).toBeLessThanOrEqual(200);
      // The observation is stamped when the answer arrives.
      expect(result.data.observedAt.getTime()).toBeGreaterThan(NOW.getTime());
    }
    expect(new Set(durations).size).toBeGreaterThan(1);
    expect(durations[5]).toBe(durations[0]);
    expect(rows.map((row) => row.duration_ms)).toEqual(durations);
  });

  it("stops at once when the request is cancelled, and records it", async () => {
    // Cancelled before it started.
    const before = await failureOf(fakeProvider.searchPosts({ ...CTX, signal: AbortSignal.abort() }, searchInput()));
    expect(before.kind).toBe("aborted");
    expect(before.callId).toBe(rows[0].id);
    expect(rows[0]).toMatchObject({ model: "fake", operation: "search", status: "error", error_code: "aborted", cost_usd: 0, cost_source: "unknown" });

    // Cancelled while it was waiting.
    configureFake({ now: () => NOW });
    const controller = new AbortController();
    const started = Date.now();
    const pending = failureOf(fakeProvider.fetchTimeline({ ...CTX, signal: controller.signal }, timelineInput("demo_seo_ben")));
    controller.abort();
    const during = await pending;

    expect(during.kind).toBe("aborted");
    expect(Date.now() - started).toBeLessThan(50);
    expect(rows).toHaveLength(2);
    expect(during.callId).toBe(rows[1].id);
    expect(rows[1]).toMatchObject({ operation: "baseline", status: "error", error_code: "aborted" });
  });

  it("does not lose an answer when the ledger cannot be written", async () => {
    setLedgerWriter({
      async insert() {
        throw new Error("connection reset by peer");
      },
      async updateOutcome() {},
    });

    const result = await fakeProvider.searchPosts(CTX, searchInput());

    expect(result.data.usable).toBe(true);
    expect(result.data.candidates).toHaveLength(18);
    expect(result.callId).toMatch(UUID);
    expect(vi.mocked(logEvent)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(logEvent).mock.calls[0][4]).toBe("ledger_write_failed");
  });
});
