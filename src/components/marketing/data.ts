import "server-only";
import { cacheLife, cacheTag } from "next/cache";
import { getPosts } from "@/lib/corpus";
import { listPublicCreators } from "@/lib/creators/public";
import { describeError } from "@/lib/errors";
import { logEvent } from "@/lib/events";
import { getHomepageExamples, getPublicTopic, listPublicTopics, publicFinding, type PublicTopicList, type PublicTopicPage } from "@/lib/feed/public";
import { listFindings } from "@/lib/feed/store";
import type { Finding } from "@/lib/feed/types";
import { isResearchError } from "@/lib/research/errors";

/**
 * What the public pages read, cached.
 *
 * Every reader goes through the data layers (src/lib/feed/public.ts, src/lib/creators/public.ts,
 * src/lib/feed/store.ts with `publicTopicsOnly`), which own every rule about what may be shown
 * publicly; this file only composes and caches their results for signed-out pages.
 *
 * Caching: a good answer is kept for hours (`cacheLife("hours")`), so the pages are prerendered
 * and served from the cache. When the library cannot be reached the answer is kept for seconds
 * only, which turns the section into a request-time hole until the library answers again —
 * a failure is never stored for long. Callers render these readers inside <Suspense>.
 */

const TAGS = { site: "public-site", home: "public-home", topics: "public-topics" } as const;

/** Slugs are lower-case words joined by single hyphens (the same rule as the topic directory). */
const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const SLUG_MAX = 120;
const CURSOR_MAX = 400;

export function isTopicSlug(value: string): boolean {
  return value.length > 0 && value.length <= SLUG_MAX && SLUG_RE.test(value);
}

async function report(message: string, err: unknown, code: string): Promise<void> {
  console.error(`[public-site] ${message}`, describeError(err));
  await logEvent("warn", "public-site", message, { error: describeError(err) }, code);
}

/* ------------------------------------------------------------------------------------------------
 * Home
 * ---------------------------------------------------------------------------------------------- */

export type HomeContent =
  | {
      status: "ok";
      /** Homepage-worthy standouts from public topics (breakouts and high performers), newest first. */
      examples: Finding[];
      /** The strongest current emerging subject (or trend) from a public topic, with its evidence. */
      emerging: Finding | null;
    }
  | { status: "unavailable" };

/** Emerging subjects first, then trends; within each, the order the library gave (score). Pure. */
function emergingFirst(pool: readonly Finding[]): Finding[] {
  return [...pool.filter((f) => f.kind === "emerging_topic"), ...pool.filter((f) => f.kind !== "emerging_topic")];
}

/**
 * The strongest current emerging subject on a public topic whose evidence posts are all still in
 * the library (a post removed or set aside since never appears on the home page).
 */
async function strongestEmerging(now: Date): Promise<Finding | null> {
  const pool = await listFindings({ kinds: ["emerging_topic", "trend"], publicTopicsOnly: true, order: "score", limit: 20 }, now);
  if (pool.length === 0) return null;
  const active = new Set((await getPosts(pool.flatMap((f) => f.body.evidence.map((e) => e.post_id)))).map((p) => p.id));
  const usable = emergingFirst(pool).find((f) => f.body.evidence.length > 0 && f.body.evidence.every((e) => active.has(e.post_id)));
  return usable ? publicFinding(usable) : null;
}

export async function loadHomeContent(): Promise<HomeContent> {
  "use cache";
  cacheTag(TAGS.site, TAGS.home);
  try {
    const now = new Date();
    const [examples, emerging] = await Promise.all([getHomepageExamples({ now }), strongestEmerging(now)]);
    cacheLife("hours");
    return { status: "ok", examples, emerging };
  } catch (err) {
    await report("Homepage examples could not be loaded", err, "public_home_unavailable");
    cacheLife("seconds");
    return { status: "unavailable" };
  }
}

/* ------------------------------------------------------------------------------------------------
 * Topic pages
 * ---------------------------------------------------------------------------------------------- */

export type TopicContent = { status: "ok"; page: PublicTopicPage } | { status: "missing" } | { status: "unavailable" };

export async function loadPublicTopic(slug: string): Promise<TopicContent> {
  "use cache";
  cacheTag(TAGS.site, TAGS.topics, `public-topic:${slug.slice(0, SLUG_MAX)}`);
  if (!isTopicSlug(slug)) {
    cacheLife("hours");
    return { status: "missing" };
  }
  try {
    const page = await getPublicTopic(slug, { now: new Date() });
    if (!page) {
      // A topic may become public later: check again within minutes.
      cacheLife("minutes");
      return { status: "missing" };
    }
    cacheLife("hours");
    return { status: "ok", page };
  } catch (err) {
    await report("A public topic page could not be loaded", err, "public_topic_unavailable");
    cacheLife("seconds");
    return { status: "unavailable" };
  }
}

export type DirectoryContent = { status: "ok"; list: PublicTopicList } | { status: "invalid_cursor" } | { status: "unavailable" };

export const DIRECTORY_PAGE_SIZE = 48;

export async function loadTopicDirectory(cursor: string | null): Promise<DirectoryContent> {
  "use cache";
  cacheTag(TAGS.site, TAGS.topics);
  if (cursor !== null && (cursor.length === 0 || cursor.length > CURSOR_MAX)) {
    cacheLife("hours");
    return { status: "invalid_cursor" };
  }
  try {
    const list = await listPublicTopics({ limit: DIRECTORY_PAGE_SIZE, cursor, now: new Date() });
    cacheLife("hours");
    return { status: "ok", list };
  } catch (err) {
    if (isResearchError(err) && err.code === "invalid_input") {
      cacheLife("hours");
      return { status: "invalid_cursor" };
    }
    await report("The public topic directory could not be loaded", err, "public_topics_unavailable");
    cacheLife("seconds");
    return { status: "unavailable" };
  }
}

/** Topic pages prerendered at build time (the first page of the directory). Never throws. */
export async function prebuiltTopicSlugs(): Promise<string[]> {
  try {
    const list = await listPublicTopics({ limit: 100 });
    return list.items.map((item) => item.slug).filter(isTopicSlug);
  } catch {
    return [];
  }
}

/* ------------------------------------------------------------------------------------------------
 * Sitemap
 * ---------------------------------------------------------------------------------------------- */

/** Upper bounds on what one sitemap file lists (the format allows 50,000 addresses). */
const SITEMAP_TOPICS_MAX = 20_000;
const SITEMAP_CREATORS_MAX = 20_000;

export type SitemapEntries = {
  topics: { slug: string; updatedAt: string | null }[];
  creators: { handle: string; updatedAt: string | null }[];
};

/** Every topic and creator the data layers mark public, page by page. Throws when the library cannot be read. */
export async function publicSitemapEntries(): Promise<SitemapEntries> {
  const topics: SitemapEntries["topics"] = [];
  let cursor: string | null = null;
  do {
    const page: PublicTopicList = await listPublicTopics({ limit: 100, cursor });
    for (const item of page.items) if (isTopicSlug(item.slug)) topics.push({ slug: item.slug, updatedAt: item.updatedAt });
    cursor = page.nextCursor;
  } while (cursor && topics.length < SITEMAP_TOPICS_MAX);

  const creators: SitemapEntries["creators"] = [];
  let after: string | null = null;
  do {
    const page = await listPublicCreators({ limit: 500, cursor: after });
    for (const item of page.items) creators.push({ handle: item.handle, updatedAt: item.updatedAt });
    after = page.nextCursor;
  } while (after && creators.length < SITEMAP_CREATORS_MAX);

  return { topics: topics.slice(0, SITEMAP_TOPICS_MAX), creators: creators.slice(0, SITEMAP_CREATORS_MAX) };
}
