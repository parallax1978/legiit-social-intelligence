import { describe, expect, it } from "vitest";
import { FatalError } from "@/lib/errors";
import { assessPost } from "@/lib/intel/qualify";
import type { Assessment, BaselineSamplePost } from "@/lib/intel/types";
import { EvidenceItemSchema } from "@/lib/research/types";
import { DEFAULT_POLICY } from "@/lib/settings/policy";
import { toEvidenceItem } from "@/lib/corpus/assess";
import { clearlyBelow, judgeObservation, needsSnapshot, validateProfile, type PriorReading } from "@/lib/corpus/ingest";
import {
  chunk,
  isQualifiedClass,
  mapAnalysis,
  mapBaseline,
  mapChunks,
  mapCreator,
  mapMetrics,
  mapObservation,
  mapPost,
  mapTopic,
  parseAssessment,
  parseCohort,
  parseGuidance,
  parseSample,
  sampleToJson,
  toCount,
  toNumber,
  toPostFacts,
  uniqueIds,
  type AnalysisRow,
  type BaselineRow,
  type CreatorRow,
  type ObservationRow,
  type PostAuthorRow,
  type PostRow,
  type TopicRow,
} from "@/lib/corpus/mappers";
import { relevanceConfidence } from "@/lib/corpus/posts";
import { fingerprintSearch, normaliseHandles, normaliseQueries, searchSignature } from "@/lib/corpus/searches";
import {
  TOPIC_SIMILARITY,
  cleanTopicName,
  identifyingReference,
  mergeWorkingQueries,
  nameSimilarity,
  sameSubject,
  similarityFilters,
  slugify,
  topicNameKey,
  trigrams,
} from "@/lib/corpus/topics";

const NOW = new Date("2026-12-10T12:00:00Z");
const HOUR = 3_600_000;
const X_EPOCH = 1288834974657n;

/** A valid X post id whose encoded publish time is `date`. */
function idAt(date: Date, seq = 1): string {
  return String(((BigInt(date.getTime()) - X_EPOCH) << 22n) + BigInt(seq));
}

const POST_ID = "11111111-1111-4111-8111-111111111111";
const CREATOR_ID = "22222222-2222-4222-8222-222222222222";
const TOPIC_ID = "33333333-3333-4333-8333-333333333333";

function postRow(partial: Partial<PostRow> = {}): PostRow {
  const postedAt = new Date(NOW.getTime() - 72 * HOUR);
  const platformId = idAt(postedAt);
  return {
    id: POST_ID,
    platform_post_id: platformId,
    url: `https://x.com/maker/status/${platformId}`,
    creator_id: CREATOR_ID,
    text: "How we cut onboarding time in half",
    lang: "en",
    posted_at: postedAt.toISOString(),
    post_type: "original",
    media_type: "none",
    views: 30_000,
    likes: 600,
    replies: null,
    reposts: null,
    quotes: null,
    bookmarks: null,
    author_followers: 900,
    metrics_observed_at: NOW.toISOString(),
    observation_count: 2,
    evidence: "corroborated",
    classification: null,
    assessment: null,
    assessed_at: null,
    performance_score: null,
    first_seen_at: new Date(NOW.getTime() - 70 * HOUR).toISOString(),
    ...partial,
  };
}

const AUTHOR: PostAuthorRow = { id: CREATOR_ID, handle: "maker", display_name: "The Maker", followers: 1200 };

function observation(at: Date, partial: Partial<ObservationRow> = {}): ObservationRow {
  return { observed_at: at.toISOString(), views: null, likes: null, replies: null, reposts: null, quotes: null, bookmarks: null, author_followers: null, flags: [], ...partial };
}

/** What the database driver hands back for a bigint or numeric column in some configurations. */
function asDriverString(value: string): number {
  return value as unknown as number;
}

describe("numbers from the database", () => {
  it("reads numbers and numeric strings, and keeps what was not observed as null", () => {
    expect(toNumber(12.5)).toBe(12.5);
    expect(toNumber("4999999998")).toBe(4_999_999_998);
    expect(toNumber("")).toBeNull();
    expect(toNumber("abc")).toBeNull();
    expect(toNumber(Number.NaN)).toBeNull();
    expect(toNumber(null)).toBeNull();
    expect(toNumber(undefined)).toBeNull();
  });

  it("never turns a missing count into zero, and keeps an observed zero", () => {
    expect(toCount(null)).toBeNull();
    expect(toCount(undefined)).toBeNull();
    expect(toCount(-3)).toBeNull();
    expect(toCount(0)).toBe(0);
    expect(toCount("17")).toBe(17);
    expect(mapMetrics({ views: null, likes: 0, replies: null, reposts: 4, quotes: null, bookmarks: null })).toEqual({
      views: null,
      likes: 0,
      replies: null,
      reposts: 4,
      quotes: null,
      bookmarks: null,
    });
  });
});

describe("id and batching helpers", () => {
  it("keeps distinct well-formed ids in their original order", () => {
    expect(uniqueIds([POST_ID, "not-an-id", POST_ID.toUpperCase(), CREATOR_ID, null, 7])).toEqual([POST_ID, CREATOR_ID]);
  });

  it("splits lists into bounded parts and joins the results in order", async () => {
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(chunk([], 3)).toEqual([]);
    const sizes: number[] = [];
    const doubled = await mapChunks([1, 2, 3, 4, 5, 6, 7], 3, async (part) => {
      sizes.push(part.length);
      return part.map((n) => n * 2);
    });
    expect(doubled).toEqual([2, 4, 6, 8, 10, 12, 14]);
    expect(sizes).toEqual([3, 3, 1]);
  });
});

describe("post rows", () => {
  it("maps a stored post with its author", () => {
    const row = postRow();
    const post = mapPost(row, AUTHOR);
    expect(post.id).toBe(POST_ID);
    expect(post.platform).toBe("x");
    expect(post.handle).toBe("maker");
    expect(post.displayName).toBe("The Maker");
    expect(post.followers).toBe(1200); // the creator's latest count wins over the one seen with the post
    expect(post.postedAt.toISOString()).toBe(row.posted_at);
    expect(post.observedAt?.toISOString()).toBe(NOW.toISOString());
    expect(post.metrics).toEqual({ views: 30_000, likes: 600, replies: null, reposts: null, quotes: null, bookmarks: null });
    expect(post.evidence).toBe("corroborated");
    expect(post.classification).toBeNull();
    expect(post.assessment).toBeNull();
    expect(post.score).toBeNull();
  });

  it("normalises bigint and numeric columns that arrive as strings", () => {
    const post = mapPost(postRow({ views: asDriverString("4999999998"), performance_score: asDriverString("87.5") }), AUTHOR);
    expect(post.metrics.views).toBe(4_999_999_998);
    expect(post.score).toBe(87.5);
  });

  it("falls back to the follower count seen with the post, and to safe defaults for unknown vocabulary", () => {
    const post = mapPost(postRow({ post_type: "story", media_type: "hologram", evidence: "rumour", classification: "amazing", text: null }), { ...AUTHOR, followers: null, display_name: "" });
    expect(post.followers).toBe(900);
    expect(post.displayName).toBeNull();
    expect(post.postType).toBe("unknown");
    expect(post.mediaType).toBe("unknown");
    expect(post.evidence).toBe("provider_reported");
    expect(post.classification).toBeNull();
    expect(post.text).toBe("");
  });

  it("reads a stored assessment back exactly, and treats a document of another shape as absent", () => {
    const assessment = assessPost(
      { platformPostId: "1999000000000000001", postedAt: new Date(NOW.getTime() - 72 * HOUR), observedAt: NOW, metrics: mapMetrics(postRow()), postType: "original", mediaType: "none", authorFollowers: 900 },
      { baseline: null, cohort: null, rules: DEFAULT_POLICY.qualification, now: NOW },
    );
    const stored: unknown = JSON.parse(JSON.stringify(assessment));
    expect(parseAssessment(stored)).toEqual(assessment);
    expect(parseAssessment({ classification: "verified_outlier" })).toBeNull();
    expect(parseAssessment(null)).toBeNull();
    expect(parseAssessment("verified_outlier")).toBeNull();

    const post = mapPost(postRow({ classification: assessment.classification, assessment: JSON.parse(JSON.stringify(assessment)), performance_score: assessment.score }), AUTHOR);
    expect(post.assessment).toEqual(assessment);
    expect(post.classification).toBe(assessment.classification);
    expect(isQualifiedClass(post.classification)).toBe(assessment.classification !== "unqualified");
    expect(isQualifiedClass(null)).toBe(false);
    expect(isQualifiedClass("unqualified")).toBe(false);
  });
});

describe("observations and post facts", () => {
  const t0 = new Date(NOW.getTime() - 40 * HOUR);
  const t1 = new Date(NOW.getTime() - 30 * HOUR);
  const t15 = new Date(NOW.getTime() - 25 * HOUR);
  const t2 = new Date(NOW.getTime() - 20 * HOUR);
  const t3 = new Date(NOW.getTime() - 10 * HOUR);

  it("maps one look at a post and drops a look without a readable time", () => {
    expect(mapObservation(observation(t1, { views: 3000, likes: 30, author_followers: 900 }))).toEqual({
      observedAt: t1,
      views: 3000,
      likes: 30,
      replies: null,
      reposts: null,
      quotes: null,
      bookmarks: null,
      authorFollowers: 900,
    });
    expect(mapObservation({ ...observation(t1), observed_at: "not a time" })).toBeNull();
  });

  it("dates the view count by the look that supplied it and measures velocity only from looks that agree", () => {
    const post = mapPost(postRow({ views: 5000, likes: 50, metrics_observed_at: t3.toISOString() }), AUTHOR);
    const facts = toPostFacts(post, 900, [
      observation(t3, { likes: 50 }), // the newest look showed no view count
      observation(t2, { views: 5000, likes: 40 }),
      observation(t15, { views: 9000, flags: ["views_regressed", "rejected"] }),
      observation(t1, { views: 3000 }),
      observation(t0, { views: 4000, flags: ["views_regressed"] }),
    ]);
    expect(facts.observedAt).toEqual(t2);
    expect(facts.metrics.views).toBe(5000);
    expect(facts.authorFollowers).toBe(900);
    expect((facts.observations ?? []).map((o) => [o.observedAt.toISOString(), o.views])).toEqual([[t1.toISOString(), 3000]]);
  });

  it("keeps the stored observation time when no look carries the stored view count", () => {
    const post = mapPost(postRow({ views: 5000, metrics_observed_at: t3.toISOString() }), { ...AUTHOR, followers: 1200 });
    const facts = toPostFacts(post, null, []);
    expect(facts.observedAt).toEqual(t3);
    expect(facts.authorFollowers).toBe(1200);
    expect(facts.observations).toEqual([]);
  });
});

describe("creator, topic, baseline and analysis rows", () => {
  it("maps a creator", () => {
    const row: CreatorRow = {
      id: CREATOR_ID,
      handle: "maker",
      display_name: null,
      bio: "",
      followers: null,
      following: 310,
      verified_type: "blue",
      followers_observed_at: null,
      post_count: 12,
      qualified_post_count: 4,
      outlier_post_count: 1,
      latest_baseline_id: null,
      baseline_checked_at: null,
      is_public: false,
      first_seen_at: "2026-12-01T00:00:00+00:00",
      last_seen_at: "2026-12-09T00:00:00+00:00",
    };
    const creator = mapCreator(row);
    expect(creator.followers).toBeNull();
    expect(creator.following).toBe(310);
    expect(creator.bio).toBeNull();
    expect(creator.followersObservedAt).toBeNull();
    expect(creator.postCount).toBe(12);
    expect(creator.firstSeenAt.toISOString()).toBe("2026-12-01T00:00:00.000Z");
  });

  it("maps a topic and reduces its guidance to what the application understands", () => {
    const row: TopicRow = {
      id: TOPIC_ID,
      slug: "technical-seo",
      name: "Technical SEO",
      description: null,
      status: "archived",
      origin: "import",
      aliases: ["tech seo"],
      guidance: { scope: "  Site architecture and crawling  ", include: ["crawl budget", 7, ""], exclude: "gardening", queries: ["technical seo tips"], unknown: true },
      demand_score: asDriverString("3.5"),
      follower_count: 2,
      research_count: 5,
      post_count: 40,
      qualified_post_count: 11,
      is_public: false,
      created_at: "2026-11-01T00:00:00+00:00",
    };
    const topic = mapTopic(row);
    expect(topic.status).toBe("candidate");
    expect(topic.origin).toBe("user_demand");
    expect(topic.demandScore).toBe(3.5);
    expect(topic.guidance).toEqual({ scope: "Site architecture and crawling", include: ["crawl budget"], queries: ["technical seo tips"] });
    expect(parseGuidance(null)).toEqual({});
    expect(parseGuidance(["scope"])).toEqual({});
  });

  it("reads niche statistics only when there is a usable sample", () => {
    const views = { p25: 400, p50: 1800, p75: 9000, p90: 40_000 };
    expect(parseCohort({ n: 42, window_days: 28, views, velocity: { p50: 20, p75: 90, p90: 400 }, computed_at: NOW.toISOString() })).toEqual({
      n: 42,
      views,
      velocity: { p50: 20, p75: 90, p90: 400 },
    });
    expect(parseCohort({ n: "12", views: { p25: "1", p50: "2", p75: "3", p90: "4" }, velocity: { p50: null, p75: null, p90: null } })).toEqual({
      n: 12,
      views: { p25: 1, p50: 2, p75: 3, p90: 4 },
      velocity: null,
    });
    expect(parseCohort({ n: 0, views: { p25: null, p50: null, p75: null, p90: null }, velocity: { p50: null, p75: null, p90: null } })).toBeNull();
    expect(parseCohort({ n: 5, views: { p25: 1, p50: null, p75: 3, p90: 4 } })).toBeNull();
    expect(parseCohort(null)).toBeNull();
  });

  it("stores and reads back a baseline sample exactly", () => {
    const sample: BaselineSamplePost[] = [
      { id: "1999000000000000001", views: 300, likes: 4, engagement: 6, postedAt: "2026-12-01T10:00:00.000Z", postType: "original" },
      { id: "1999000000000000002", views: null, likes: 9, engagement: 9, postedAt: "2026-12-02T10:00:00.000Z", postType: "quote" },
    ];
    const stored: unknown = JSON.parse(JSON.stringify(sampleToJson(sample)));
    expect(stored).toEqual([
      { id: "1999000000000000001", views: 300, likes: 4, engagement: 6, posted_at: "2026-12-01T10:00:00.000Z", post_type: "original" },
      { id: "1999000000000000002", views: null, likes: 9, engagement: 9, posted_at: "2026-12-02T10:00:00.000Z", post_type: "quote" },
    ]);
    expect(parseSample(stored)).toEqual(sample);
    expect(parseSample([{ views: 3 }, "x", { id: "1", posted_at: "nope" }])).toEqual([]);
    expect(parseSample(null)).toEqual([]);

    const row: BaselineRow = {
      id: "44444444-4444-4444-8444-444444444444",
      creator_id: CREATOR_ID,
      computed_at: NOW.toISOString(),
      window_days: 60,
      reliability: "reliable",
      sample_size: 2,
      median_views: asDriverString("300"),
      p25_views: 300,
      p75_views: 300,
      mad_log_views: 0,
      median_likes: 6.5,
      median_engagement: 7.5,
      median_engagement_rate: asDriverString("0.02"),
      posts_per_week: null,
      sample: sampleToJson(sample),
    };
    const baseline = mapBaseline(row);
    expect(baseline.creatorId).toBe(CREATOR_ID);
    expect(baseline.baseline.medianViews).toBe(300);
    expect(baseline.baseline.medianEngagementRate).toBe(0.02);
    expect(baseline.baseline.postsPerWeek).toBeNull();
    expect(baseline.baseline.reliability).toBe("reliable");
    expect(baseline.baseline.sample).toEqual(sample);
    expect(mapBaseline({ ...row, reliability: "great" }).baseline.reliability).toBe("insufficient");
  });

  it("maps an interpretation and drops values outside the known range or vocabulary", () => {
    const row: AnalysisRow = {
      post_id: POST_ID,
      hook: "A surprising number up front",
      hook_type: "statistic",
      format: "thread",
      angle: "",
      emotion: null,
      narrative: null,
      content_type: "insight",
      audience_signal: "applause",
      controversy: 1.4,
      is_promotional: null,
      summary: "Explains a growth experiment",
    };
    const analysis = mapAnalysis(row);
    expect(analysis.hook).toBe("A surprising number up front");
    expect(analysis.angle).toBeNull();
    expect(analysis.audienceSignal).toBeNull();
    expect(analysis.controversy).toBeNull();
    expect(analysis.isPromotional).toBeNull();
    expect(mapAnalysis({ ...row, audience_signal: "question", controversy: asDriverString("0.4"), is_promotional: true })).toMatchObject({
      audienceSignal: "question",
      controversy: 0.4,
      isPromotional: true,
    });
  });
});

describe("slugify", () => {
  const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;

  it("turns subject names into lower-case hyphenated identifiers", () => {
    expect(slugify("Technical SEO")).toBe("technical-seo");
    expect(slugify("  AI   agents!! ")).toBe("ai-agents");
    expect(slugify("Café Culture")).toBe("cafe-culture");
    expect(slugify("Founder's journey")).toBe("founders-journey");
    expect(slugify("Next.js")).toBe("next-js");
    expect(slugify(".NET")).toBe("net");
  });

  it("spells out symbols that would otherwise make different subjects collide", () => {
    expect(slugify("C++")).toBe("c-plus-plus");
    expect(slugify("C#")).toBe("c-sharp");
    expect(slugify("C")).toBe("c");
    expect(slugify("R&D")).toBe("r-and-d");
    expect(slugify("#buildinpublic")).toBe("buildinpublic");
  });

  it("gives names in other scripts a stable identifier of their own", () => {
    const a = slugify("日本語のマーケティング");
    const b = slugify("韓国語のマーケティング");
    expect(a).toMatch(SLUG);
    expect(a).toBe(slugify("日本語のマーケティング"));
    expect(a).not.toBe(b);
    expect(slugify("日本 SEO")).toMatch(/^seo-[0-9a-f]{10}$/);
    expect(slugify("日本 SEO")).not.toBe(slugify("SEO"));
    expect(slugify("🔥 Marketing")).toBe("marketing");
    expect(slugify("!!!")).toMatch(/^topic-[0-9a-f]{10}$/);
  });

  it("always satisfies the stored slug format and length", () => {
    const names = ["Technical SEO", "a".repeat(200), "x - y - z", "--edge--", "Ünïcödé Nämé", "100% organic growth", "B2B SaaS / PLG", "日本語 " + "x".repeat(120)];
    for (const name of names) {
      const slug = slugify(name);
      expect(slug).toMatch(SLUG);
      expect(slug.length).toBeLessThanOrEqual(80);
    }
  });
});

describe("topic names", () => {
  function rejection(input: unknown): FatalError | null {
    try {
      cleanTopicName(input);
      return null;
    } catch (err) {
      return err instanceof FatalError ? err : null;
    }
  }

  it("trims and tidies a generic subject name", () => {
    expect(cleanTopicName("  Technical   SEO \n")).toBe("Technical SEO");
    expect(cleanTopicName('"Creator economy"')).toBe("Creator economy");
    expect(cleanTopicName("‘AI agents’")).toBe("AI agents");
    expect(cleanTopicName("Ｔｅｃｈｎｉｃａｌ ＳＥＯ")).toBe("Technical SEO");
  });

  it("keeps product and technology names that contain punctuation", () => {
    for (const name of ["C++", "C#", ".NET", "ASP.NET Core", "Node.js", "Next.js", "Q&A formats", "Character.AI", "B2B SaaS", "Web3 / crypto", "U.S. politics"]) {
      expect(cleanTopicName(name)).toBe(name);
    }
  });

  it("rejects names that are empty or too long", () => {
    for (const input of ["", "   ", "?!", null, undefined, 42, "x".repeat(81)]) {
      const err = rejection(input);
      expect(err).toBeInstanceOf(FatalError);
      expect(err?.code).toBe("invalid_topic_name");
      expect(err?.retryable).toBe(false);
    }
    expect(cleanTopicName("x".repeat(80))).toHaveLength(80);
  });

  it("rejects handles, links and email addresses", () => {
    const bad = [
      "@somecreator",
      "Growth tips by @somecreator",
      "jane.doe@example.org",
      "contact jane@agency.io for SEO",
      "https://example.com/pricing",
      "http://localhost:3000",
      "ftp://files.example.org",
      "www.mystore.shop",
      "mystore.com",
      "marketing for mystore.com",
      "Example.com/pricing page",
      "x.com/somecreator/status/1",
    ];
    for (const name of bad) {
      const err = rejection(name);
      expect(err, name).toBeInstanceOf(FatalError);
      expect(err?.code).toBe("invalid_topic_name");
    }
    expect(identifyingReference("jane.doe@example.org")).toBe("email");
    expect(identifyingReference("ask @jane")).toBe("handle");
    expect(identifyingReference("see https://example.com")).toBe("url");
    expect(identifyingReference("Technical SEO")).toBeNull();
  });

  it("compares names ignoring case and spacing", () => {
    expect(topicNameKey("  Technical   SEO ")).toBe("technical seo");
    expect(topicNameKey("ＡＩ Agents")).toBe("ai agents");
  });
});

describe("name similarity", () => {
  it("builds trigrams the way pg_trgm does", () => {
    expect([...trigrams("cat")].sort()).toEqual(["  c", " ca", "at ", "cat"]);
    expect([...trigrams("AI & ML")].sort()).toEqual(["  a", "  m", " ai", " ml", "ai ", "ml "]);
    expect(trigrams("!!!").size).toBe(0);
  });

  it("matches pg_trgm's documented similarity", () => {
    // PostgreSQL manual, pg_trgm: similarity('word', 'two words') = 0.36363637
    expect(nameSimilarity("word", "two words")).toBeCloseTo(4 / 11, 6);
    expect(nameSimilarity("Technical SEO", "technical seo")).toBe(1);
    expect(nameSimilarity("", "seo")).toBe(0);
  });

  it("treats close spellings as one subject and different subjects as different", () => {
    expect(nameSimilarity("AI agents", "AI agent")).toBeGreaterThanOrEqual(TOPIC_SIMILARITY);
    expect(nameSimilarity("Technical SEO", "Technical SEO tips")).toBeGreaterThanOrEqual(TOPIC_SIMILARITY);
    expect(nameSimilarity("Email marketing", "E-mail marketing")).toBeGreaterThanOrEqual(TOPIC_SIMILARITY);
    expect(nameSimilarity("React", "React Native")).toBeLessThan(TOPIC_SIMILARITY);
    expect(nameSimilarity("Technical SEO", "Local SEO")).toBeLessThan(TOPIC_SIMILARITY);
    expect(nameSimilarity("AI", "AI agents")).toBeLessThan(TOPIC_SIMILARITY);
  });

  it("keeps apart names that trigrams alone would confuse", () => {
    expect(nameSimilarity("C", "C++")).toBe(1); // punctuation is invisible to trigrams
    expect(sameSubject("C", "C++")).toBe(false);
    expect(sameSubject("C++", "C#")).toBe(false);
    expect(sameSubject("iPhone 15", "iPhone 16")).toBe(false);
    expect(sameSubject("B2B marketing", "B2C marketing")).toBe(false);
    expect(sameSubject("Men's health", "Women's health")).toBe(false);
    expect(sameSubject("Women's health", "Men's health")).toBe(false);
    expect(sameSubject("React", "React Native")).toBe(false);

    expect(sameSubject("AI agents", "AI agent")).toBe(true);
    expect(sameSubject("Email marketing", "E-mail marketing")).toBe(true);
    expect(sameSubject("The creator economy", "Creator economy")).toBe(true);
    expect(sameSubject("Technical SEO tips", "Technical SEO")).toBe(true);
    expect(sameSubject("Techncal SEO", "Technical SEO")).toBe(true);
    expect(sameSubject("B2B SaaS", "b2b  saas")).toBe(true);
    expect(sameSubject("B2B SaaS growth", "B2B SaaS")).toBe(false); // 9 of 16 trigrams shared: below the threshold
    expect(sameSubject("iPhone 16 Pro", "iphone 16 pro")).toBe(true);
  });

  /** Evaluate one database filter produced by similarityFilters against a name, in plain JavaScript. */
  function filterMatches(filter: string, name: string): boolean {
    const contains = /^name\.ilike\.\*(.+)\*$/u.exec(filter);
    if (contains) return name.toLowerCase().includes(contains[1]);
    const pattern = /^name\.imatch\."(.+)"$/u.exec(filter);
    if (!pattern) throw new Error(`Unexpected filter: ${filter}`);
    return new RegExp(pattern[1].replaceAll("[^[:alnum:]]", "[^\\p{L}\\p{N}]"), "iu").test(name);
  }

  it("selects candidates so that no sufficiently similar name can be missed", () => {
    const names = [
      "AI",
      "AI agents",
      "AI agent",
      "A/B testing",
      "SEO",
      "Technical SEO",
      "Technical SEO tips",
      "Local SEO",
      "Email marketing",
      "E-mail marketing",
      "Email marketing automation",
      "React",
      "React Native",
      "Creator economy",
      "The creator economy",
      "Indie hacking",
      "Indie hackers",
      "B2B SaaS",
      "B2B SaaS growth",
      "Go",
      "Golang",
      "C",
      "C++",
      "日本語のマーケティング",
      "日本語マーケティング",
      "Personal finance",
      "Personal finances",
    ];
    let similarPairs = 0;
    for (const a of names) {
      const filters = similarityFilters(a);
      expect(filters.length).toBeGreaterThan(0);
      for (const b of names) {
        if (nameSimilarity(a, b) < TOPIC_SIMILARITY) continue;
        similarPairs++;
        expect(filters.some((f) => filterMatches(f, b)), `"${a}" must find "${b}"`).toBe(true);
      }
    }
    expect(similarPairs).toBeGreaterThan(names.length); // more than just every name with itself
  });

  it("searches short names by their word boundaries", () => {
    expect(similarityFilters("AI")).toEqual(expect.arrayContaining(['name.imatch."(^|[^[:alnum:]])ai"']));
    expect(similarityFilters("Technical SEO").every((f) => f.startsWith("name.ilike.*") || f.startsWith('name.imatch."'))).toBe(true);
    expect(similarityFilters("!!!")).toEqual([]);
  });
});

describe("search fingerprints", () => {
  const base = {
    kind: "discovery",
    topicId: TOPIC_ID,
    intent: "proven",
    queries: ["technical SEO tips min_faves:50", "Site architecture"],
    fromDate: "2026-11-26",
    toDate: "2026-12-10",
    handles: [] as string[],
  };

  it("normalises queries: lower-case, single spaces, no duplicates, sorted", () => {
    expect(normaliseQueries(["  Technical   SEO\ttips ", "site architecture", "TECHNICAL SEO TIPS", "", "   "])).toEqual(["site architecture", "technical seo tips"]);
    expect(normaliseQueries([])).toEqual([]);
    expect(normaliseQueries([null, 7, "ok"])).toEqual(["ok"]);
    expect(normaliseHandles(["@Maker", "maker", " Other_One "])).toEqual(["maker", "other_one"]);
  });

  it("is a stable sha256 hex digest", () => {
    const fp = fingerprintSearch(base);
    expect(fp).toMatch(/^[0-9a-f]{64}$/);
    expect(fingerprintSearch({ ...base })).toBe(fp);
  });

  it("does not depend on the order, letter case or spacing of queries and handles", () => {
    const fp = fingerprintSearch({ ...base, handles: ["Maker", "other_one"] });
    expect(
      fingerprintSearch({
        ...base,
        queries: ["site   architecture", "  TECHNICAL seo TIPS  min_faves:50", "Site architecture"],
        handles: ["@other_one", "@MAKER", "maker"],
        kind: " Discovery ",
        intent: "PROVEN",
        topicId: TOPIC_ID.toUpperCase(),
      }),
    ).toBe(fp);
  });

  it("changes when the search itself changes", () => {
    const fp = fingerprintSearch(base);
    const variants = [
      { ...base, kind: "baseline" },
      { ...base, topicId: null },
      { ...base, intent: "emerging" },
      { ...base, queries: [...base.queries, "crawl budget"] },
      { ...base, fromDate: "2026-11-27" },
      { ...base, toDate: "2026-12-11" },
      { ...base, handles: ["maker"] },
    ];
    const seen = new Set(variants.map(fingerprintSearch));
    expect(seen.size).toBe(variants.length);
    expect(seen.has(fp)).toBe(false);
  });

  it("reads dates as days and missing parts as absent", () => {
    expect(fingerprintSearch({ ...base, fromDate: "2026-11-26T00:00:00Z" })).toBe(fingerprintSearch(base));
    expect(searchSignature({ kind: "profile" })).toEqual({ v: 1, kind: "profile", topic: null, intent: null, queries: [], from: null, to: null, handles: [] });
    expect(fingerprintSearch({ kind: "profile", handles: ["maker"] })).toBe(fingerprintSearch({ kind: "profile", topicId: null, intent: "", queries: [], fromDate: null, toDate: null, handles: ["@Maker"] }));
  });
});

describe("remembered search phrasing", () => {
  it("adds new phrasing without duplicates and keeps the newest twelve", () => {
    // Phrasing that is used again moves to the newest end, in its latest spelling.
    expect(mergeWorkingQueries(["technical seo tips", "site architecture"], ["Technical  SEO tips", "crawl budget min_faves:20"])).toEqual([
      "site architecture",
      "Technical SEO tips",
      "crawl budget min_faves:20",
    ]);
    expect(mergeWorkingQueries(["a b", "A  B", "c"], [])).toEqual(["a b", "c"]);
    const many = Array.from({ length: 15 }, (_, i) => `query number ${i + 1}`);
    const kept = mergeWorkingQueries(many.slice(0, 10), many.slice(10));
    expect(kept).toHaveLength(12);
    expect(kept[0]).toBe("query number 4");
    expect(kept[11]).toBe("query number 15");
  });

  it("never remembers phrasing that names an account or a site", () => {
    expect(mergeWorkingQueries([], ["from:somecreator seo", "seo tips @somecreator", "seo url:example.com", "see https://example.com/x", "(to:someone) tips", "seo -is:retweet lang:en", "", "x".repeat(201)])).toEqual([
      "seo -is:retweet lang:en",
    ]);
  });
});

describe("relevance confidence", () => {
  it("is highest for a clear yes or a clear no", () => {
    expect(relevanceConfidence(0.5)).toBe(0);
    expect(relevanceConfidence(1)).toBe(0.5);
    expect(relevanceConfidence(0)).toBe(0.5);
    expect(relevanceConfidence(0.9)).toBeGreaterThan(relevanceConfidence(0.6));
    expect(relevanceConfidence(0.1)).toBeCloseTo(relevanceConfidence(0.9), 10);
  });
});

describe("judging a new look at a post", () => {
  const earlier = new Date(NOW.getTime() - 6 * HOUR);
  const prior = (partial: Partial<PriorReading> = {}): PriorReading => ({ views: 1000, likes: 20, observedAt: earlier, evidence: "provider_reported", ...partial });
  const look = (views: number | null, likes: number | null = 25, cited = true, observedAt = NOW) => ({ views, likes, observedAt, cited });

  it("only calls a number clearly lower beyond a small tolerance", () => {
    expect(clearlyBelow(950, 1000)).toBe(false);
    expect(clearlyBelow(900, 1000)).toBe(false);
    expect(clearlyBelow(899, 1000)).toBe(true);
    expect(clearlyBelow(8, 10)).toBe(false); // tiny counts jitter by a view or two
    expect(clearlyBelow(7, 10)).toBe(true);
    expect(clearlyBelow(1200, 1000)).toBe(false);
  });

  it("has nothing to compare a first look with", () => {
    expect(judgeObservation(null, look(1000))).toEqual({ flags: [], evidence: null });
    expect(judgeObservation(prior({ observedAt: null }), look(10))).toEqual({ flags: [], evidence: null });
  });

  it("confirms a post when a later cited look agrees with the earlier one", () => {
    expect(judgeObservation(prior(), look(1500))).toEqual({ flags: [], evidence: "corroborated" });
    expect(judgeObservation(prior(), look(960))).toEqual({ flags: [], evidence: "corroborated" });
    expect(judgeObservation(prior({ views: null }), look(null, 22))).toEqual({ flags: [], evidence: "corroborated" });
  });

  it("does not confirm on a look the provider did not cite, or when nothing comparable was seen", () => {
    expect(judgeObservation(prior(), look(1500, 25, false))).toEqual({ flags: [], evidence: null });
    expect(judgeObservation(prior({ views: null, likes: null }), look(1500))).toEqual({ flags: [], evidence: null });
    expect(judgeObservation(prior({ evidence: "corroborated" }), look(1500))).toEqual({ flags: [], evidence: null });
  });

  it("flags a clear drop in views and withholds confirmation", () => {
    expect(judgeObservation(prior(), look(500))).toEqual({ flags: ["views_regressed"], evidence: null });
  });

  it("rejects a clear drop below numbers that two looks had agreed on", () => {
    expect(judgeObservation(prior({ evidence: "corroborated" }), look(500))).toEqual({ flags: ["views_regressed", "rejected"], evidence: null });
  });

  it("accepts the lower number once a second look agrees with it, and withdraws the confirmation", () => {
    expect(judgeObservation(prior({ evidence: "corroborated", rejectedViews: 500 }), look(520))).toEqual({ flags: ["views_regressed"], evidence: "provider_reported" });
    expect(judgeObservation(prior({ evidence: "corroborated", rejectedViews: 500 }), look(200))).toEqual({ flags: ["views_regressed", "rejected"], evidence: null });
  });

  it("flags a drop in likes without rejecting the look", () => {
    expect(judgeObservation(prior(), look(1100, 5))).toEqual({ flags: ["likes_regressed"], evidence: null });
    expect(judgeObservation(prior({ views: null }), look(null, 5))).toEqual({ flags: ["likes_regressed"], evidence: null });
  });

  it("handles an older look that arrives late", () => {
    const late = new Date(earlier.getTime() - 2 * HOUR);
    expect(judgeObservation(prior(), look(800, 15, true, late))).toEqual({ flags: ["out_of_order"], evidence: "corroborated" });
    expect(judgeObservation(prior(), look(5000, 15, true, late))).toEqual({ flags: ["out_of_order", "rejected"], evidence: null });
    expect(judgeObservation(prior(), look(null, null, true, late))).toEqual({ flags: ["out_of_order"], evidence: null });
  });
});

describe("follower snapshots", () => {
  const at = NOW;
  const row = (hoursAgo: number, followers: number | null, providerCallId: string | null = null) => ({ observedAt: new Date(at.getTime() - hoursAgo * HOUR), followers, providerCallId });

  it("records a count when there is no recent snapshot or the count changed", () => {
    expect(needsSnapshot([], { observedAt: at, followers: 1000, callId: null })).toBe(true);
    expect(needsSnapshot([row(2, 990)], { observedAt: at, followers: 1000, callId: null })).toBe(true);
    expect(needsSnapshot([row(5, 1000), row(1, 990)], { observedAt: at, followers: 1000, callId: null })).toBe(true);
  });

  it("does not repeat an unchanged count or the same provider response", () => {
    expect(needsSnapshot([row(2, 1000)], { observedAt: at, followers: 1000, callId: null })).toBe(false);
    expect(needsSnapshot([row(0, 1000)], { observedAt: at, followers: 1000, callId: null })).toBe(false);
    expect(needsSnapshot([row(3, 990, "call-1")], { observedAt: at, followers: 1000, callId: "call-1" })).toBe(false);
    expect(needsSnapshot([row(3, 990, "call-1")], { observedAt: at, followers: 1000, callId: "call-2" })).toBe(true);
  });
});

describe("profile validation", () => {
  it("accepts a sane profile and cleans its fields", () => {
    expect(validateProfile({ handle: "@Maker", displayName: "  The Maker ", bio: "Building things.\u0000", followers: "12,400", following: 310, verifiedType: "Blue", userId: "123456789" }, "maker")).toEqual({
      handle: "Maker",
      displayName: "The Maker",
      bio: "Building things.",
      followers: 12_400,
      following: 310,
      verifiedType: "blue",
      platformUserId: "123456789",
    });
  });

  it("treats zero and impossible counts as unknown", () => {
    const profile = validateProfile({ handle: "maker", followers: 0, following: 0 }, null);
    expect(profile?.followers).toBeNull();
    expect(profile?.following).toBeNull();
    expect(validateProfile({ handle: "maker", followers: 3_000_000_000 }, null)?.followers).toBeNull();
    expect(validateProfile({ handle: "maker", followers: -5 }, null)?.followers).toBeNull();
    expect(validateProfile({ handle: "maker", followers: "many" }, null)?.followers).toBeNull();
  });

  it("rejects a profile of another account or without a valid handle", () => {
    expect(validateProfile({ handle: "someone_else", followers: 10 }, "maker")).toBeNull();
    expect(validateProfile({ handle: "not a handle" }, null)).toBeNull();
    expect(validateProfile({ followers: 10 }, null)).toBeNull();
    expect(validateProfile(null, null)).toBeNull();
    expect(validateProfile(undefined, "maker")).toBeNull();
  });

  it("drops fields that are not what they claim to be", () => {
    const profile = validateProfile({ handle: "maker", bio: "x".repeat(5000), verifiedType: "<script>", userId: "12ab", displayName: 42 }, null);
    expect(profile?.bio).toHaveLength(1000);
    expect(profile?.verifiedType).toBeNull();
    expect(profile?.platformUserId).toBeNull();
    expect(profile?.displayName).toBeNull();
  });
});

describe("evidence items", () => {
  function assessed(): { assessment: Assessment; row: PostRow } {
    const base = postRow();
    const assessment = assessPost(
      { platformPostId: base.platform_post_id, postedAt: new Date(base.posted_at), observedAt: NOW, metrics: mapMetrics(base), postType: "original", mediaType: "none", authorFollowers: 900 },
      { baseline: null, cohort: null, rules: DEFAULT_POLICY.qualification, now: NOW },
    );
    return { assessment, row: postRow({ classification: assessment.classification, assessment: JSON.parse(JSON.stringify(assessment)), assessed_at: NOW.toISOString(), performance_score: assessment.score }) };
  }

  it("freezes a stored post as evidence, with the engine's own sentence as its performance", () => {
    const { assessment, row } = assessed();
    const post = mapPost(row, AUTHOR);
    const item = toEvidenceItem(post, {
      alias: "P3",
      relevance: 0.92,
      role: "example",
      analysis: { postId: POST_ID, hook: "A number up front", hookType: "statistic", format: "thread", angle: "contrarian", emotion: null, narrative: null, contentType: null, audienceSignal: null, controversy: null, isPromotional: null, summary: null },
    });
    expect(EvidenceItemSchema.safeParse(item).success).toBe(true);
    expect(item.alias).toBe("P3");
    expect(item.post_id).toBe(POST_ID);
    expect(item.platform_post_id).toBe(row.platform_post_id);
    expect(item.handle).toBe("maker");
    expect(item.followers).toBe(1200);
    expect(item.posted_at).toBe(new Date(row.posted_at).toISOString());
    expect(item.observed_at).toBe(NOW.toISOString());
    expect(item.metrics).toEqual({ views: 30_000, likes: 600, replies: null, reposts: null, quotes: null, bookmarks: null });
    expect(item.classification).toBe(assessment.classification);
    expect(item.score).toBe(assessment.score);
    expect(item.performance).toBe(assessment.summary);
    expect(item.facts.age_hours).toBe(assessment.facts.ageHours);
    expect(item.facts.follower_reach).toBe(assessment.facts.followerReach);
    expect(item.facts.observation_count).toBe(2);
    expect(item.flags.small_account).toBe(assessment.flags.smallAccount);
    expect(item.flags.views_unavailable).toBe(false);
    expect(item.relevance).toBe(0.92);
    expect(item.role).toBe("example");
    expect(item.analysis).toEqual({ hook: "A number up front", hook_type: "statistic", format: "thread", angle: "contrarian" });
    expect(item.evidence_kind).toBe("corroborated");
  });

  it("carries unknown numbers as null and an absent interpretation as null", () => {
    const { row } = assessed();
    const item = toEvidenceItem(mapPost({ ...row, replies: null, metrics_observed_at: null }, { ...AUTHOR, followers: null }), { alias: "P1", relevance: null, role: "discussion" });
    expect(item.metrics.replies).toBeNull();
    expect(item.observed_at).toBeNull();
    expect(item.followers).toBe(900);
    expect(item.relevance).toBeNull();
    expect(item.analysis).toBeNull();
  });

  it("refuses a post that has not been assessed, or an alias outside the report format", () => {
    const unassessed = mapPost(postRow(), AUTHOR);
    expect(() => toEvidenceItem(unassessed, { alias: "P1", relevance: 0.9, role: "example" })).toThrowError(FatalError);
    const { row } = assessed();
    let code: string | null = null;
    try {
      toEvidenceItem(mapPost(row, AUTHOR), { alias: "first", relevance: 0.9, role: "example" });
    } catch (err) {
      code = err instanceof FatalError ? err.code : null;
    }
    expect(code).toBe("invalid_evidence");
  });
});
