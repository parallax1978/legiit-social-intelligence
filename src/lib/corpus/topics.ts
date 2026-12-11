import "server-only";
import { createHash } from "node:crypto";
import { FatalError, RetryableError } from "@/lib/errors";
import { cleanText } from "@/lib/intel/validate";
import type { Json, Tables } from "@/lib/supabase/database.types";
import { svc, unwrap, type Db } from "@/lib/supabase/service";
import { TOPIC_COLUMNS, isUuid, mapTopic, parseGuidance, toDate, uniqueIds, type TopicRow } from "./mappers";
import type { LibraryTopic } from "./types";

/**
 * Topics: the subjects the library is organised by.
 *
 * Topics are shared by every customer, so nothing identifying may end up in one: a topic name is
 * a generic subject name ("Technical SEO"), never a handle, a link or an address, and the same
 * goes for the guidance stored with it. Which customer follows which topic is private and lives
 * in `user_topics`; every function touching it filters by the user id it is given.
 */

/* ------------------------------------------------------------------------------------------------
 * Names (pure)
 * ---------------------------------------------------------------------------------------------- */

export const TOPIC_NAME_MAX = 80;
/** Two names at least this similar (trigram similarity, 0–1) are treated as the same subject. */
export const TOPIC_SIMILARITY = 0.6;
const MAX_ALIASES = 20;
const MAX_QUERIES = 12;
const MAX_GUIDANCE_ITEMS = 12;

const TLDS = "com|net|org|io|co|ai|app|dev|xyz|me|info|biz|shop|store|site|online|blog|tech|gg|tv|ly|so|to|fm|uk|us|de|fr|es|it|nl|in|ca|au";
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/;
const HANDLE_RE = /@[A-Za-z0-9_]/;
const URL_SCHEME_RE = /[a-z][a-z0-9+.-]*:\/\//i;
const URL_WWW_RE = /(?:^|[^a-z0-9])www\.[a-z0-9-]/i;
/** A domain followed by a path, in any letter case: example.com/pricing */
const URL_PATH_RE = new RegExp(`[a-z0-9-]+\\.(?:${TLDS})/\\S`, "i");
/**
 * A bare domain. Lower-case only on purpose: "mystore.com" is an address, while product names
 * that happen to look like one are written with capitals ("ASP.NET", "Character.AI") and stay valid.
 */
const BARE_DOMAIN_RE = new RegExp(`(?:^|[^A-Za-z0-9.-])[a-z0-9-]+(?:\\.[a-z0-9-]+)*\\.(?:${TLDS})(?![A-Za-z0-9-])`);

/** What kind of identifying reference a text contains, if any. */
export function identifyingReference(text: string): "email" | "handle" | "url" | null {
  if (EMAIL_RE.test(text)) return "email";
  if (HANDLE_RE.test(text)) return "handle";
  if (URL_SCHEME_RE.test(text) || URL_WWW_RE.test(text) || URL_PATH_RE.test(text) || BARE_DOMAIN_RE.test(text)) return "url";
  return null;
}

function invalidName(message: string): FatalError {
  return new FatalError(message, { code: "invalid_topic_name" });
}

/**
 * Check and tidy a topic name. Returns the trimmed name with whitespace collapsed.
 * Throws a FatalError for anything that is not a generic subject name: empty, longer than
 * 80 characters, or containing a handle, a link or an email address.
 */
export function cleanTopicName(input: unknown): string {
  if (typeof input !== "string") throw invalidName("A topic needs a name");
  // Compatibility forms are folded first (full-width letters and punctuation become plain ones),
  // so the characters removed next cannot come back in another guise.
  const name = cleanText(input, 2000)
    .normalize("NFKC")
    .replace(/["\\{}<>`]/g, "")
    .replace(/\s+/g, " ")
    .replace(/^[\s'“”‘’,;:!?-]+|[\s'“”‘’,;:-]+$/g, "")
    .trim();
  if (name.length === 0 || !/[\p{L}\p{N}]/u.test(name)) throw invalidName("A topic needs a name");
  if (name.length > TOPIC_NAME_MAX) throw invalidName(`A topic name can be at most ${TOPIC_NAME_MAX} characters`);
  const reference = identifyingReference(name);
  if (reference === "email") throw invalidName("A topic name cannot contain an email address");
  if (reference === "handle") throw invalidName("A topic name cannot contain an account handle");
  if (reference === "url") throw invalidName("A topic name cannot contain a link");
  return name;
}

/** The form in which names and aliases are compared: lower-case, single spaces. */
export function topicNameKey(name: string): string {
  return name.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

function shortHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 10);
}

/**
 * A URL-safe identifier for a topic name: lower-case words joined by hyphens.
 * Accents are dropped ("Café" → "cafe"), a few symbols are spelled out ("C++" → "c-plus-plus",
 * "C#" → "c-sharp", "R&D" → "r-and-d"). Names written in a script that has no such form get a
 * stable suffix derived from the name, so different names never share a slug by accident.
 */
export function slugify(name: string): string {
  const source = typeof name === "string" ? name : "";
  const folded = source
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  const ascii = folded
    .replace(/&/g, " and ")
    .replace(/\+/g, " plus ")
    .replace(/([a-z])#/g, "$1 sharp ")
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const otherScript = /[^\p{ASCII}]/u.test(folded) && /\p{L}/u.test(folded.replace(/[\p{ASCII}]/gu, ""));
  if (otherScript || ascii.length === 0) {
    const suffix = shortHash(topicNameKey(source));
    const head = ascii.slice(0, TOPIC_NAME_MAX - suffix.length - 1).replace(/-+$/g, "");
    return head.length > 0 ? `${head}-${suffix}` : `topic-${suffix}`;
  }
  return ascii.slice(0, TOPIC_NAME_MAX).replace(/-+$/g, "");
}

/**
 * The set of three-character sequences of a text, built the way Postgres' pg_trgm builds them:
 * lower-case, split into words of letters and digits, each word padded with two spaces in
 * front and one behind.
 */
export function trigrams(text: string): Set<string> {
  const out = new Set<string>();
  for (const word of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    const padded = `  ${word} `;
    for (let i = 0; i + 3 <= padded.length; i++) out.add(padded.slice(i, i + 3));
  }
  return out;
}

/** Trigram similarity of two names (0–1): shared trigrams over all trigrams, as pg_trgm's similarity(). */
export function nameSimilarity(a: string, b: string): number {
  const left = trigrams(a);
  const right = trigrams(b);
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const t of left) if (right.has(t)) shared++;
  return shared / (left.size + right.size - shared);
}

function nameWords(name: string): string[] {
  return name.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

/**
 * Whether two names are close enough to be treated as one subject.
 *
 * Trigram similarity of at least TOPIC_SIMILARITY is required, and three differences that
 * trigrams cannot see (or barely see) keep names apart even when they are that similar:
 *   - "+" and "#", which carry meaning in names ("C", "C++" and "C#" are three subjects);
 *   - numbers, which name versions, models and years ("iPhone 15" is not "iPhone 16");
 *   - a word of one name that no word of the other starts like ("Men's health" is not
 *     "Women's health", although one is spelled inside the other).
 * A wrongly split subject can be merged later; a wrongly merged one mixes two subjects' posts,
 * so these checks only ever make matching stricter.
 */
export function sameSubject(a: string, b: string): boolean {
  if (nameSimilarity(a, b) < TOPIC_SIMILARITY) return false;
  const marks = (text: string): string => (text.match(/[+#]/g) ?? []).sort().join("");
  if (marks(a) !== marks(b)) return false;
  const wordsA = nameWords(a);
  const wordsB = nameWords(b);
  const numbers = (words: string[]): string => words.filter((w) => /\p{N}/u.test(w)).sort().join(" ");
  if (numbers(wordsA) !== numbers(wordsB)) return false;
  const startsLikeSome = (few: string[], many: string[]): boolean => {
    const initials = new Set(many.map((w) => Array.from(w)[0]));
    return few.every((w) => initials.has(Array.from(w)[0]));
  };
  if (wordsA.length < wordsB.length) return startsLikeSome(wordsA, wordsB);
  if (wordsB.length < wordsA.length) return startsLikeSome(wordsB, wordsA);
  return startsLikeSome(wordsA, wordsB) && startsLikeSome(wordsB, wordsA);
}

/** Rough rarity of a trigram: uncommon letters, digits and non-Latin characters make better search keys. */
function rarity(trigram: string): number {
  const common = "etaoinshrdlcumwfgypbvkjxqz";
  let score = 0;
  for (const ch of trigram) {
    const at = common.indexOf(ch);
    score += ch === " " ? -30 : at === -1 ? 30 : at;
  }
  return score;
}

/**
 * Filters that together find EVERY stored name at least TOPIC_SIMILARITY similar to `name`.
 *
 * Why this is complete: a name that similar must contain at least 60% of this name's trigrams,
 * so it can miss at most 40% of them. Any selection of more than 40% of the trigrams therefore
 * includes at least one that the other name contains too. Each selected trigram becomes one
 * "name contains …" condition (inside a word: plain text; at a word boundary: a small pattern).
 */
export function similarityFilters(name: string): string[] {
  const all = [...trigrams(name)];
  if (all.length === 0) return [];
  const needed = Math.floor((1 - TOPIC_SIMILARITY) * all.length + 1e-9) + 1;
  const boundary = "[^[:alnum:]]";
  const picked = all.sort((x, y) => rarity(y) - rarity(x)).slice(0, needed);
  return picked.map((t) => {
    if (!t.includes(" ")) return `name.ilike.*${t}*`;
    const core = t.trim();
    const startsWord = t.startsWith(" ");
    const endsWord = t.endsWith(" ");
    return `name.imatch."${startsWord ? `(^|${boundary})` : ""}${core}${endsWord ? `($|${boundary})` : ""}"`;
  });
}

/** Text that may be stored with a shared topic: cleaned, single-line, and free of identifying references. */
function sharedText(value: unknown, max: number): string | null {
  const text = cleanText(value, max * 4).replace(/\s+/g, " ").trim().slice(0, max).trim();
  return text.length > 0 && identifyingReference(text) === null ? text : null;
}

function sharedList(value: unknown, maxItems: number, maxLength: number): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    const text = sharedText(item, maxLength);
    if (!text || seen.has(text.toLowerCase())) continue;
    seen.add(text.toLowerCase());
    out.push(text);
    if (out.length >= maxItems) break;
  }
  return out;
}

/** True when a search query names an account or a site; such phrasing is never kept as shared guidance. */
function namesAnAccount(query: string): boolean {
  return identifyingReference(query) !== null || /(?:^|[\s(-])(?:from|to|url):/i.test(query);
}

/**
 * Add search phrasing that worked to the phrasing already remembered: cleaned, without
 * duplicates (ignoring case and spacing), newest last, at most twelve — the oldest fall away.
 * Queries that name an account or a site are not remembered.
 */
export function mergeWorkingQueries(existing: readonly string[], added: readonly unknown[]): string[] {
  const out: string[] = [];
  const position = new Map<string, number>();
  const push = (raw: unknown, fresh: boolean): void => {
    const query = cleanText(raw, 800).replace(/\s+/g, " ").trim();
    if (query.length === 0 || query.length > 200 || namesAnAccount(query)) return;
    const key = query.toLowerCase();
    const at = position.get(key);
    if (at !== undefined) {
      if (!fresh) return;
      // Used again: it moves to the newest end.
      out.splice(at, 1);
      position.clear();
      out.forEach((q, i) => position.set(q.toLowerCase(), i));
    }
    position.set(key, out.length);
    out.push(query);
  };
  for (const q of existing) push(q, false);
  for (const q of added) push(q, true);
  return out.slice(Math.max(0, out.length - MAX_QUERIES));
}

/* ------------------------------------------------------------------------------------------------
 * Rows
 * ---------------------------------------------------------------------------------------------- */

const TOPIC_ROW_COLUMNS = `${TOPIC_COLUMNS}, updated_at` as const;
type TopicFullRow = TopicRow & Pick<Tables<"topics">, "merged_into" | "updated_at">;
type TopicStatus = LibraryTopic["status"];
type TopicPatch = { description?: string; guidance?: NonNullable<Json>; aliases?: string[]; status?: TopicStatus };

const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const PAGE = 500;
const MAX_ROWS = 5000;
const MAX_MERGE_HOPS = 5;

async function loadTopicRow(db: Db, column: "id" | "slug", value: string): Promise<TopicFullRow | null> {
  const rows: TopicFullRow[] = unwrap(await db.from("topics").select(TOPIC_ROW_COLUMNS).eq(column, value).limit(1), "load topic") ?? [];
  return rows[0] ?? null;
}

/** A topic that was merged into another stands for that other topic. */
async function followMerges(db: Db, row: TopicFullRow): Promise<TopicFullRow> {
  let current = row;
  for (let hop = 0; hop < MAX_MERGE_HOPS && current.status === "merged" && current.merged_into; hop++) {
    const next = await loadTopicRow(db, "id", current.merged_into);
    if (!next || next.id === current.id) break;
    current = next;
  }
  return current;
}

/**
 * Change a topic without losing somebody else's change: the update only applies when the row is
 * still as it was read, otherwise the row is read again and the change recomputed.
 */
async function changeTopic(db: Db, start: TopicFullRow, decide: (row: TopicFullRow) => TopicPatch | null): Promise<TopicFullRow> {
  let row = start;
  for (let attempt = 0; attempt < 4; attempt++) {
    const patch = decide(row);
    if (!patch || Object.keys(patch).length === 0) return row;
    const updated: TopicFullRow[] =
      unwrap(await db.from("topics").update(patch).eq("id", row.id).eq("updated_at", row.updated_at).select(TOPIC_ROW_COLUMNS), "update topic") ?? [];
    if (updated.length > 0) return updated[0];
    const again = await loadTopicRow(db, "id", row.id);
    if (!again) throw new FatalError("Topic not found", { code: "topic_not_found" });
    row = again;
  }
  throw new RetryableError("The topic is being changed by something else; try again", { code: "topic_busy" });
}

/* ------------------------------------------------------------------------------------------------
 * Resolving
 * ---------------------------------------------------------------------------------------------- */

export type ResolveTopicInput = {
  name: string;
  description?: string | null;
  scope?: string | null;
  include?: string[];
  exclude?: string[];
  origin: LibraryTopic["origin"];
};

type Offered = { description: string | null; scope: string | null; include: string[]; exclude: string[] };

type Match = { row: TopicFullRow; how: "slug" | "alias" | "similar" };

async function findMatch(db: Db, name: string, key: string, slug: string): Promise<Match | null> {
  const conditions = [`slug.eq.${slug}`, `aliases.cs.{"${key}"}`, ...similarityFilters(name)];
  const candidates: TopicFullRow[] = [];
  while (candidates.length < MAX_ROWS) {
    const rows: TopicFullRow[] =
      unwrap(
        await db
          .from("topics")
          .select(TOPIC_ROW_COLUMNS)
          .or(conditions.join(","))
          .order("id", { ascending: true })
          .range(candidates.length, candidates.length + PAGE - 1),
        "find matching topics",
      ) ?? [];
    candidates.push(...rows);
    if (rows.length < PAGE) break;
  }

  const bySlug = candidates.find((row) => row.slug === slug);
  if (bySlug) return { row: bySlug, how: "slug" };
  const byAlias = candidates.find((row) => topicNameKey(row.name) === key || (row.aliases ?? []).some((alias) => topicNameKey(alias) === key));
  if (byAlias) return { row: byAlias, how: "alias" };

  let best: { row: TopicFullRow; similarity: number } | null = null;
  for (const row of candidates) {
    if (!sameSubject(name, row.name)) continue;
    const similarity = nameSimilarity(name, row.name);
    const better =
      !best ||
      similarity > best.similarity ||
      (similarity === best.similarity && (row.demand_score > best.row.demand_score || (row.demand_score === best.row.demand_score && row.created_at < best.row.created_at)));
    if (better) best = { row, similarity };
  }
  return best ? { row: best.row, how: "similar" } : null;
}

function isRecord(value: unknown): value is { [key: string]: Json | undefined } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** What joining new input into an existing topic changes: only gaps are filled, nothing is overwritten. */
function fillGaps(row: TopicFullRow, key: string, offered: Offered, how: Match["how"], activate: boolean): TopicPatch | null {
  const patch: TopicPatch = {};

  if (!row.description && offered.description) patch.description = offered.description;

  const stored = parseGuidance(row.guidance);
  const guidance: { [key: string]: Json | undefined } = isRecord(row.guidance) ? { ...row.guidance } : {};
  let guidanceChanged = false;
  if (!stored.scope && offered.scope) {
    guidance.scope = offered.scope;
    guidanceChanged = true;
  }
  if ((stored.include ?? []).length === 0 && offered.include.length > 0) {
    guidance.include = offered.include;
    guidanceChanged = true;
  }
  if ((stored.exclude ?? []).length === 0 && offered.exclude.length > 0) {
    guidance.exclude = offered.exclude;
    guidanceChanged = true;
  }
  if (guidanceChanged) patch.guidance = guidance;

  // A different spelling that led here is remembered, so it matches directly next time.
  const aliases = row.aliases ?? [];
  if (how !== "alias" && topicNameKey(row.name) !== key && !aliases.some((alias) => topicNameKey(alias) === key) && aliases.length < MAX_ALIASES) {
    patch.aliases = [...aliases, key];
  }

  // A merged topic whose target no longer exists stands on its own again.
  if (row.status === "merged") patch.status = activate ? "active" : "candidate";
  else if (activate && row.status === "candidate") patch.status = "active";

  return Object.keys(patch).length > 0 ? patch : null;
}

/**
 * Find the topic a subject name refers to, or create it.
 *
 * An existing topic matches by slug, by alias or name (ignoring case), or by a name at least
 * 60% similar (see sameSubject); a topic that was merged into another resolves to that other topic. Matching never
 * overwrites what a topic already knows — it only fills an empty description or empty guidance
 * fields, and remembers the new spelling as an alias. Without a match a `candidate` topic is
 * created (`active` with `opts.activate`, which also activates a matched candidate).
 *
 * Throws a FatalError (code "invalid_topic_name") when the name is not a generic subject name.
 * Descriptions and guidance containing a handle, a link or an email address are left out.
 */
export async function resolveTopic(input: ResolveTopicInput, opts: { activate?: boolean } = {}): Promise<LibraryTopic> {
  const name = cleanTopicName(input.name);
  const key = topicNameKey(name);
  const slug = slugify(name);
  const activate = opts.activate === true;
  const offered: Offered = {
    description: sharedText(input.description, 600),
    scope: sharedText(input.scope, 800),
    include: sharedList(input.include, MAX_GUIDANCE_ITEMS, 160),
    exclude: sharedList(input.exclude, MAX_GUIDANCE_ITEMS, 160),
  };
  const origin: LibraryTopic["origin"] = ["user_demand", "onboarding", "discovered", "admin"].includes(input.origin) ? input.origin : "user_demand";

  const db = svc();
  for (let attempt = 0; attempt < 3; attempt++) {
    const match = await findMatch(db, name, key, slug);
    if (match) {
      const target = await followMerges(db, match.row);
      const how: Match["how"] = target.id === match.row.id ? match.how : "similar";
      return mapTopic(await changeTopic(db, target, (row) => fillGaps(row, key, offered, how, activate)));
    }

    const guidance: { [key: string]: Json | undefined } = {};
    if (offered.scope) guidance.scope = offered.scope;
    if (offered.include.length > 0) guidance.include = offered.include;
    if (offered.exclude.length > 0) guidance.exclude = offered.exclude;
    const created = await db
      .from("topics")
      .insert({ slug, name, description: offered.description, status: activate ? "active" : "candidate", origin, aliases: [], guidance })
      .select(TOPIC_ROW_COLUMNS)
      .single();
    // Somebody created the same subject a moment ago: go round again and join it.
    if (created.error?.code === "23505") continue;
    const row = unwrap(created, "create topic");
    if (row) return mapTopic(row);
  }
  throw new RetryableError("Could not resolve the topic; try again", { code: "topic_conflict" });
}

/* ------------------------------------------------------------------------------------------------
 * Reading
 * ---------------------------------------------------------------------------------------------- */

/** The topic with this id (any status), or null. A merged topic resolves to the topic it was merged into. */
export async function getTopic(id: string): Promise<LibraryTopic | null> {
  if (!isUuid(id)) return null;
  const db = svc();
  const row = await loadTopicRow(db, "id", id);
  return row ? mapTopic(await followMerges(db, row)) : null;
}

/** The topic with this slug (any status), or null. A merged topic resolves to the topic it was merged into. */
export async function getTopicBySlug(slug: string): Promise<LibraryTopic | null> {
  const clean = typeof slug === "string" ? slug.trim().toLowerCase() : "";
  if (!SLUG_RE.test(clean)) return null;
  const db = svc();
  const row = await loadTopicRow(db, "slug", clean);
  return row ? mapTopic(await followMerges(db, row)) : null;
}

export type TopicOrder = "demand" | "recent" | "name" | "posts" | "followers" | "research";

const ORDER_COLUMNS: Record<string, { column: "demand_score" | "created_at" | "name" | "qualified_post_count" | "post_count" | "follower_count" | "research_count"; ascending: boolean }> = {
  demand: { column: "demand_score", ascending: false },
  demand_score: { column: "demand_score", ascending: false },
  recent: { column: "created_at", ascending: false },
  created_at: { column: "created_at", ascending: false },
  name: { column: "name", ascending: true },
  posts: { column: "qualified_post_count", ascending: false },
  qualified_post_count: { column: "qualified_post_count", ascending: false },
  post_count: { column: "post_count", ascending: false },
  followers: { column: "follower_count", ascending: false },
  follower_count: { column: "follower_count", ascending: false },
  research: { column: "research_count", ascending: false },
  research_count: { column: "research_count", ascending: false },
};

/**
 * Topics, by default the most in-demand first. Without `status`, merged topics are left out
 * (they stand for another topic); pass a status or a list of statuses to choose.
 * `orderBy` also accepts the column it stands for (e.g. "demand_score", "created_at").
 */
export async function listTopics(opts: {
  status?: TopicStatus | TopicStatus[];
  limit: number;
  orderBy?: TopicOrder | "demand_score" | "created_at" | "qualified_post_count" | "post_count" | "follower_count" | "research_count";
}): Promise<LibraryTopic[]> {
  const limit = Number.isFinite(opts.limit) ? Math.min(Math.max(Math.floor(opts.limit), 0), MAX_ROWS) : 0;
  if (limit === 0) return [];
  const statuses: TopicStatus[] = opts.status === undefined ? ["active", "candidate", "paused"] : Array.isArray(opts.status) ? opts.status : [opts.status];
  if (statuses.length === 0) return [];
  const order = ORDER_COLUMNS[opts.orderBy ?? "demand"] ?? ORDER_COLUMNS.demand;

  const db = svc();
  const rows: TopicFullRow[] = [];
  while (rows.length < limit) {
    const size = Math.min(PAGE, limit - rows.length);
    const page: TopicFullRow[] =
      unwrap(
        await db
          .from("topics")
          .select(TOPIC_ROW_COLUMNS)
          .in("status", statuses)
          .order(order.column, { ascending: order.ascending })
          .order("id", { ascending: true })
          .range(rows.length, rows.length + size - 1),
        "list topics",
      ) ?? [];
    rows.push(...page);
    if (page.length < size) break;
  }
  return rows.map(mapTopic);
}

/* ------------------------------------------------------------------------------------------------
 * Demand
 * ---------------------------------------------------------------------------------------------- */

/**
 * Record that customers care about a topic. `amount` is added to the demand score (default 1;
 * a negative amount is decay and never takes the score below zero); `research` also counts one
 * research run. Applied atomically in the database.
 */
export async function bumpDemand(topicId: string, opts: { research?: boolean; amount?: number } = {}): Promise<void> {
  if (!isUuid(topicId)) return;
  const amount = typeof opts.amount === "number" && Number.isFinite(opts.amount) ? Math.min(Math.max(opts.amount, -1000), 1000) : 1;
  unwrap(await svc().rpc("topic_bump", { p_topic: topicId, p_demand: amount, p_research: opts.research ? 1 : 0 }), "bump topic demand");
}

/* ------------------------------------------------------------------------------------------------
 * Following (private to each customer)
 * ---------------------------------------------------------------------------------------------- */

export type FollowSource = "onboarding" | "research" | "manual" | "inferred";
export type FollowedTopic = LibraryTopic & { followSource: string; followedAt: Date | null };

const FOLLOW_SOURCES: ReadonlySet<string> = new Set(["onboarding", "research", "manual", "inferred"]);

async function recountFollowers(db: Db, topicId: string): Promise<number> {
  const counted = await db.from("user_topics").select("topic_id", { count: "exact", head: true }).eq("topic_id", topicId);
  unwrap(counted, "count topic followers");
  return counted.count ?? 0;
}

/**
 * Make a customer follow a topic. Following a topic twice changes nothing.
 * The topic's follower count is recounted, a candidate topic becomes active, and a NEW follow
 * adds one point of demand (callers need not bump demand for a follow themselves).
 * A merged topic is followed as the topic it was merged into. Returns the followed topic.
 */
export async function followTopic(userId: string, topicId: string, source: FollowSource): Promise<LibraryTopic> {
  if (!isUuid(userId)) throw new FatalError("Cannot follow a topic without a valid user", { code: "invalid_user" });
  if (!isUuid(topicId)) throw new FatalError("Topic not found", { code: "topic_not_found" });
  const db = svc();
  const found = await loadTopicRow(db, "id", topicId);
  if (!found) throw new FatalError("Topic not found", { code: "topic_not_found" });
  const topic = await followMerges(db, found);

  const added =
    unwrap(
      await db
        .from("user_topics")
        .upsert({ user_id: userId, topic_id: topic.id, source: FOLLOW_SOURCES.has(source) ? source : "manual" }, { onConflict: "user_id,topic_id", ignoreDuplicates: true })
        .select("topic_id"),
      "follow topic",
    ) ?? [];

  const followers = await recountFollowers(db, topic.id);
  unwrap(await db.from("topics").update({ follower_count: followers }).eq("id", topic.id), "store topic follower count");
  if (added.length > 0) await bumpDemand(topic.id, { amount: 1 });

  const current = (await loadTopicRow(db, "id", topic.id)) ?? topic;
  return mapTopic(await changeTopic(db, current, (row) => (row.status === "candidate" ? { status: "active" } : null)));
}

/** Stop a customer following a topic. Returns false when they were not following it. */
export async function unfollowTopic(userId: string, topicId: string): Promise<boolean> {
  if (!isUuid(userId) || !isUuid(topicId)) return false;
  const db = svc();
  // The follow may have been recorded against a topic that was later merged into this one.
  const merged = unwrap(await db.from("topics").select("id").eq("merged_into", topicId).limit(100), "load merged topics") ?? [];
  const topicIds = uniqueIds([topicId, ...merged.map((row) => row.id)]);
  const removed = unwrap(await db.from("user_topics").delete().eq("user_id", userId).in("topic_id", topicIds).select("topic_id"), "unfollow topic") ?? [];
  if (removed.length === 0) return false;
  for (const id of uniqueIds(removed.map((row) => row.topic_id))) {
    const followers = await recountFollowers(db, id);
    unwrap(await db.from("topics").update({ follower_count: followers }).eq("id", id), "store topic follower count");
  }
  return true;
}

/**
 * The topics one customer follows, oldest follow first. Only rows of the given user are read.
 * A followed topic that was merged into another is returned as that other topic (once).
 */
export async function listUserTopics(userId: string): Promise<FollowedTopic[]> {
  if (!isUuid(userId)) return [];
  const db = svc();
  const rows =
    unwrap(
      await db
        .from("user_topics")
        .select(`source, created_at, topics!inner(${TOPIC_ROW_COLUMNS})`)
        .eq("user_id", userId)
        .order("created_at", { ascending: true })
        .order("topic_id", { ascending: true })
        .limit(1000),
      "list followed topics",
    ) ?? [];
  const out: FollowedTopic[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const followed: TopicFullRow = row.topics;
    const topic = followed.status === "merged" ? await followMerges(db, followed) : followed;
    if (topic.status === "merged" || seen.has(topic.id)) continue;
    seen.add(topic.id);
    out.push({ ...mapTopic(topic), followSource: row.source, followedAt: toDate(row.created_at) });
  }
  return out;
}

/* ------------------------------------------------------------------------------------------------
 * Relations and remembered phrasing
 * ---------------------------------------------------------------------------------------------- */

export type TopicRelationKind = "related" | "subtopic" | "adjacent";

/**
 * Record that one topic leads to another (`relatedTopicId` is the neighbour or sub-topic of
 * `topicId`). Seeing the same link again counts as further evidence for it.
 * Returns false when there is nothing to link (unknown ids, or a topic and itself).
 */
export async function linkTopics(topicId: string, relatedTopicId: string, kind: TopicRelationKind): Promise<boolean> {
  if (!isUuid(topicId) || !isUuid(relatedTopicId)) return false;
  const from = topicId.toLowerCase();
  const to = relatedTopicId.toLowerCase();
  if (from === to) return false;
  const relation: TopicRelationKind = kind === "subtopic" || kind === "adjacent" ? kind : "related";
  const db = svc();
  for (let attempt = 0; attempt < 2; attempt++) {
    const existing = unwrap(await db.from("topic_relations").select("evidence_count").eq("topic_id", from).eq("related_topic_id", to).limit(1), "load topic relation") ?? [];
    if (existing.length > 0) {
      unwrap(
        await db
          .from("topic_relations")
          .update({ kind: relation, evidence_count: existing[0].evidence_count + 1, updated_at: new Date().toISOString() })
          .eq("topic_id", from)
          .eq("related_topic_id", to),
        "update topic relation",
      );
      return true;
    }
    const inserted = await db.from("topic_relations").insert({ topic_id: from, related_topic_id: to, kind: relation });
    if (inserted.error?.code === "23505") continue; // recorded a moment ago by something else: count this sighting on top
    if (inserted.error?.code === "23503") return false; // one of the topics does not exist
    unwrap(inserted, "store topic relation");
    return true;
  }
  return true;
}

/**
 * Remember search phrasing that brought back on-topic posts for a topic, for the planner to
 * start from next time (guidance.queries). See mergeWorkingQueries for what is kept.
 * Returns the remembered phrasing, or null when the topic does not exist.
 */
export async function rememberWorkingQueries(topicId: string, queries: readonly string[]): Promise<string[] | null> {
  if (!isUuid(topicId)) return null;
  const db = svc();
  const found = await loadTopicRow(db, "id", topicId);
  if (!found) return null;
  const start = await followMerges(db, found);
  const updated = await changeTopic(db, start, (row) => {
    const before = parseGuidance(row.guidance).queries ?? [];
    const after = mergeWorkingQueries(before, queries);
    if (after.length === before.length && after.every((q, i) => q === before[i])) return null;
    const guidance: { [key: string]: Json | undefined } = isRecord(row.guidance) ? { ...row.guidance } : {};
    guidance.queries = after;
    return { guidance };
  });
  return parseGuidance(updated.guidance).queries ?? [];
}
