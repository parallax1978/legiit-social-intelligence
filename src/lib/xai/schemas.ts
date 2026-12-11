/**
 * Output contracts of the provider layer.
 *
 * Every structured request has one definition here, made of two parts built from the SAME shape:
 *   - the JSON Schema sent to the provider as `text.format` (so the model is constrained to it), and
 *   - a reader that validates and normalises what came back (model output is untrusted data).
 *
 * JSON Schemas follow the structured-output rules in docs/notes/XAI_NOTES.md §1.5: every object
 * lists all its properties as required with `additionalProperties: false`, a nullable value is
 * `anyOf: [<schema>, {"type":"null"}]`, enums are never empty, and only enforced keywords are used.
 * Length limits live in descriptions and are applied in code (texts are clipped, numbers clamped).
 *
 * References to posts are restricted to the aliases supplied with the request: the schema carries an
 * `enum` built per request, and the reader drops anything else. The model proposes; code decides.
 */
import { z } from "zod";
import { normalizeHandle, parsePostUrl } from "@/lib/intel/snowflake";
import { cleanText, type RawPostCandidate } from "@/lib/intel/validate";
import {
  AngleIntentSchema,
  AngleSchema,
  BriefSchema,
  DraftItemSchema,
  DraftKindSchema,
  DraftPlatformSchema,
  PatternKindSchema,
  ReportDraftSchema,
  ResearchModeSchema,
  WantSchema,
  type Angle,
  type AngleIntent,
  type Brief,
  type EvidenceItem,
  type ReportDraft,
} from "@/lib/research/types";
import { stripCitationMarkup } from "./client";
import type {
  AnswerDraft,
  BriefDraft,
  ContentDraft,
  GradeDraft,
  LensDraft,
  LensKey,
  PlanOutput,
  PlanResearchInput,
  PostAnalysisDraft,
  ProfileCandidate,
  RefinementOutput,
  RelevanceJudgement,
  ResolveTopicsOutput,
  RouteOutput,
  SearchLeads,
} from "./types";

export type JsonSchema = { [key: string]: unknown };

export type ParseResult<T> = { ok: true; data: T } | { ok: false; issues: string[] };

/** One structured output: what the provider is asked for, and how the answer is read. */
export type OutputDef<T> = {
  /** Sent as `text.format.name`. */
  name: string;
  /** Sent as `text.format.schema`. */
  schema: JsonSchema;
  /** Validate and normalise the parsed JSON the model returned. */
  parse(raw: unknown): ParseResult<T>;
};

/* ------------------------------------------------------------------------------------------------
 * A small vocabulary for describing shapes. Each node carries the JSON Schema for the provider and
 * the reader for the answer, so the two cannot drift apart.
 * ---------------------------------------------------------------------------------------------- */

type Node<T> = { json: JsonSchema; zod: z.ZodType<T> };
type Shape = Record<string, Node<unknown>>;
type Out<S extends Shape> = { [K in keyof S]: S[K] extends Node<infer T> ? T : never };

/** References per item: the report contract allows 12, a stored finding keeps at most 8. */
const MAX_REPORT_REFS = 12;
const MAX_FINDING_REFS = 8;

function described(json: JsonSchema, description: string | undefined): JsonSchema {
  return description ? { ...json, description } : json;
}

/** Model-written text: citation markup out, control characters out, trimmed, clipped. */
function tidy(value: string, max: number, line: boolean): string {
  const stripped = stripCitationMarkup(value);
  return cleanText(line ? stripped.replace(/\s+/g, " ") : stripped, max);
}

type TextOptions = { /** One line: titles, names, labels. */ line?: boolean; allowEmpty?: boolean };

/** Required text. Empty after cleaning is invalid unless `allowEmpty`. */
function text(max: number, description?: string, options: TextOptions = {}): Node<string> {
  const cleaned = z.string().transform((value) => tidy(value, max, options.line === true));
  return {
    json: described({ type: "string" }, description),
    zod: options.allowEmpty ? cleaned : cleaned.pipe(z.string().min(1)),
  };
}

/** Text or null. Missing and empty both read as null. */
function nullableText(max: number, description?: string, options: { line?: boolean } = {}): Node<string | null> {
  return {
    json: described({ anyOf: [{ type: "string" }, { type: "null" }] }, description),
    zod: z
      .string()
      .nullable()
      .optional()
      .transform((value) => {
        if (value === null || value === undefined) return null;
        const cleaned = tidy(value, max, options.line === true);
        return cleaned === "" ? null : cleaned;
      }),
  };
}

/** One of a fixed set of words. */
function choice<const V extends string>(values: readonly V[], description?: string): Node<V> {
  if (values.length === 0) throw new Error("A choice needs at least one value.");
  return {
    json: described({ type: "string", enum: [...values] }, description),
    zod: z
      .string()
      .transform((value) => value.trim())
      .pipe(z.enum(values)),
  };
}

/** One of a fixed set of words, or null. Anything unrecognised reads as null (unknown). */
function nullableChoice<const V extends string>(values: readonly V[], description?: string): Node<V | null> {
  if (values.length === 0) throw new Error("A choice needs at least one value.");
  return {
    json: described({ anyOf: [{ type: "string", enum: [...values] }, { type: "null" }] }, description),
    zod: z.unknown().transform((value) => {
      if (typeof value !== "string") return null;
      const found = values.find((candidate) => candidate === value.trim());
      return found ?? null;
    }),
  };
}

/** A number from 0 to 1. The provider may not enforce the range, so it is clamped here. */
function score(description?: string): Node<number> {
  return {
    json: described({ type: "number", minimum: 0, maximum: 1 }, description),
    zod: z.number().transform((value) => Math.min(1, Math.max(0, value))),
  };
}

function nullableScore(description?: string): Node<number | null> {
  return {
    json: described({ anyOf: [{ type: "number", minimum: 0, maximum: 1 }, { type: "null" }] }, description),
    zod: z
      .number()
      .nullable()
      .optional()
      .transform((value) => (value === null || value === undefined ? null : Math.min(1, Math.max(0, value)))),
  };
}

function whole(min: number, max: number, description?: string): Node<number> {
  return {
    json: described({ type: "integer", minimum: min, maximum: max }, description),
    zod: z.number().transform((value) => Math.min(max, Math.max(min, Math.round(value)))),
  };
}

function nullableWhole(min: number, max: number, description?: string): Node<number | null> {
  return {
    json: described({ anyOf: [{ type: "integer", minimum: min, maximum: max }, { type: "null" }] }, description),
    zod: z
      .number()
      .nullable()
      .optional()
      .transform((value) => (value === null || value === undefined ? null : Math.min(max, Math.max(min, Math.round(value))))),
  };
}

function flag(description?: string): Node<boolean> {
  return { json: described({ type: "boolean" }, description), zod: z.boolean() };
}

function nullableFlag(description?: string): Node<boolean | null> {
  return {
    json: described({ anyOf: [{ type: "boolean" }, { type: "null" }] }, description),
    zod: z
      .boolean()
      .nullable()
      .optional()
      .transform((value) => value ?? null),
  };
}

/** A list of items. Extra items beyond `max` are dropped; fewer than `min` is invalid. `max: 0` means "must be empty". */
function list<T>(item: Node<T>, options: { min?: number; max: number; description?: string }): Node<T[]> {
  const min = Math.min(options.min ?? 0, options.max);
  const json: JsonSchema = { type: "array", items: item.json };
  if (min > 0) json.minItems = min;
  json.maxItems = options.max;
  const clipped = z.array(item.zod).transform((items) => items.slice(0, options.max));
  return {
    json: described(json, options.description),
    zod: min > 0 ? clipped.refine((items) => items.length >= min, { message: `needs at least ${min} item${min === 1 ? "" : "s"}` }) : clipped,
  };
}

/** A list of short texts. Missing reads as empty; blank and repeated entries are dropped. */
function textList(maxItems: number, maxLength: number, description?: string): Node<string[]> {
  return {
    json: described({ type: "array", items: { type: "string" }, maxItems }, description),
    zod: z
      .array(z.unknown())
      .nullable()
      .optional()
      .transform((items) => {
        const seen = new Set<string>();
        const out: string[] = [];
        for (const item of items ?? []) {
          if (typeof item !== "string") continue;
          const cleaned = tidy(item, maxLength, true);
          const key = cleaned.toLowerCase();
          if (cleaned === "" || seen.has(key)) continue;
          seen.add(key);
          out.push(cleaned);
        }
        return out.slice(0, maxItems);
      }),
  };
}

function aliasKey(value: string): string {
  return value.replace(/[[\]\s]/g, "").toUpperCase();
}

function aliasLookup(allowed: readonly string[]): Map<string, string> {
  return new Map(allowed.map((alias) => [aliasKey(alias), alias]));
}

/**
 * One reference to a supplied alias. The schema restricts it to the supplied set; the reader keeps
 * whatever string came back, and the caller drops items whose alias it does not know.
 */
function aliasRef(allowed: readonly string[], description?: string): Node<string> {
  const known = aliasLookup(allowed);
  return {
    json: described(allowed.length > 0 ? { type: "string", enum: [...allowed] } : { type: "string" }, description),
    zod: z.string().transform((value) => known.get(aliasKey(value)) ?? value.trim()),
  };
}

/**
 * References to supplied aliases. The schema allows only the supplied set (and nothing at all when
 * the set is empty). The reader drops unknown, malformed and repeated references.
 */
function refs(allowed: readonly string[], options: { min?: number; max?: number; description?: string } = {}): Node<string[]> {
  const max = options.max ?? MAX_REPORT_REFS;
  const known = aliasLookup(allowed);
  let json: JsonSchema;
  if (allowed.length === 0) {
    json = { type: "array", items: { type: "string" }, maxItems: 0 };
  } else {
    json = { type: "array", items: { type: "string", enum: [...allowed] } };
    if (options.min) json.minItems = Math.min(options.min, allowed.length);
    json.maxItems = Math.min(max, allowed.length);
  }
  return {
    json: described(json, options.description),
    zod: z
      .array(z.unknown())
      .nullable()
      .optional()
      .transform((items) => {
        const out: string[] = [];
        for (const item of items ?? []) {
          if (typeof item !== "string") continue;
          const alias = known.get(aliasKey(item));
          if (alias !== undefined && !out.includes(alias)) out.push(alias);
        }
        return out.slice(0, max);
      }),
  };
}

function object<S extends Shape>(shape: S, description?: string): Node<Out<S>> {
  const properties: Record<string, JsonSchema> = {};
  const fields: Record<string, z.ZodType> = {};
  for (const [key, node] of Object.entries(shape)) {
    properties[key] = node.json;
    fields[key] = node.zod;
  }
  return {
    json: described({ type: "object", properties, required: Object.keys(shape), additionalProperties: false }, description),
    // The field readers were collected in the loop above from the same shape, so the parsed object
    // has exactly the type `Out<S>`; the generic object constructor cannot express that by itself.
    zod: z.object(fields) as unknown as z.ZodType<Out<S>>,
  };
}

function nullable<T>(node: Node<T>, description?: string): Node<T | null> {
  return {
    json: described({ anyOf: [node.json, { type: "null" }] }, description),
    zod: node.zod
      .nullable()
      .optional()
      .transform((value) => value ?? null),
  };
}

function describeIssues(error: z.ZodError): string[] {
  return error.issues.slice(0, 12).map((issue) => {
    const where = issue.path.length > 0 ? issue.path.join(".") : "(root)";
    const what = issue.message.length > 160 ? `${issue.message.slice(0, 159)}…` : issue.message;
    return `${where}: ${what}`;
  });
}

/** Tie a node to the step that turns the validated wire shape into the application's type. */
function define<W, T>(name: string, node: Node<W>, finish: (wire: W, problems: string[]) => T): OutputDef<T> {
  return {
    name,
    schema: node.json,
    parse(raw) {
      const parsed = node.zod.safeParse(raw);
      if (!parsed.success) return { ok: false, issues: describeIssues(parsed.error) };
      const problems: string[] = [];
      const data = finish(parsed.data, problems);
      return problems.length > 0 ? { ok: false, issues: problems.slice(0, 12) } : { ok: true, data };
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/* ------------------------------------------------------------------------------------------------
 * Transcription outputs (the four search-type operations)
 *
 * These are read leniently on purpose. A response that paid for searches must not be thrown away
 * because one number came back as text: each field is passed on as it is and the integrity gate
 * (src/lib/intel/validate.ts) decides what is usable. Only a document without the expected list or
 * object is unreadable.
 * ---------------------------------------------------------------------------------------------- */

const POST_TYPES = ["original", "reply", "quote", "repost", "unknown"] as const;
const MEDIA_TYPES = ["none", "image", "video", "link", "poll", "unknown"] as const;
const HARD_POST_LIMIT = 200;

/** A number copied from the search tool. Schema only: transcriptions are read leniently (see above). */
function shownCount(description: string): Node<unknown> {
  return { json: { anyOf: [{ type: "integer", minimum: 0 }, { type: "null" }], description }, zod: z.unknown() };
}

const postNode = object({
  url: text(300, "The post's own URL exactly as the search tool returned it: https://x.com/<handle>/status/<id>"),
  handle: text(40, "Author's handle, without @"),
  display_name: nullableText(100, "Author's display name as shown"),
  text: text(25_000, "The post's text, copied exactly"),
  posted_at: nullableText(40, "When it was posted, as shown (ISO 8601)"),
  views: shownCount("View count as shown; null if not shown"),
  likes: shownCount("Likes as shown; null if not shown"),
  replies: shownCount("Replies as shown; null if not shown"),
  reposts: shownCount("Reposts as shown; null if not shown"),
  quotes: shownCount("Quote posts as shown; null if not shown"),
  bookmarks: shownCount("Bookmarks as shown; null if not shown"),
  author_followers: shownCount("The author's follower count as shown; null if not shown"),
  post_type: choice(POST_TYPES),
  media_type: choice(MEDIA_TYPES),
  language: nullableText(12, "Language code of the text, e.g. en"),
});

const profileNode = object({
  handle: text(40, "The account's handle, without @"),
  display_name: nullableText(100, "Display name as shown"),
  bio: nullableText(1000, "Profile description as shown"),
  followers: shownCount("Follower count as shown; null if not shown"),
  following: shownCount("Following count as shown; null if not shown"),
  verified_type: nullableText(40, 'Verification as shown, e.g. "blue", "business", "government", "none"'),
  user_id: nullableText(30, "Numeric user id as shown"),
});

const leadsNode = object({
  next_queries: textList(6, 200, "Queries worth trying next"),
  related_topics: textList(6, 80, "Neighbouring subjects noticed (generic names)"),
  creators: textList(10, 40, "Handles (without @) that looked consistently strong on the subject"),
});

const notesNode = text(1000, "Which searches ran, what was found and what was not", { allowEmpty: true });

/** What a transcription response contained, mapped to the application's field names. */
export type SearchWire = {
  posts: RawPostCandidate[];
  profile: ProfileCandidate | null;
  leads: SearchLeads;
  notes: string;
};

function unmarked(value: unknown): unknown {
  return typeof value === "string" ? stripCitationMarkup(value) : value;
}

function pick(item: Record<string, unknown>, snake: string, camel: string): unknown {
  return item[snake] !== undefined ? item[snake] : item[camel];
}

function toCandidate(item: unknown): RawPostCandidate | null {
  if (!isRecord(item)) return null;
  return {
    url: unmarked(item.url),
    handle: unmarked(item.handle),
    displayName: unmarked(pick(item, "display_name", "displayName")),
    text: unmarked(item.text),
    postedAt: unmarked(pick(item, "posted_at", "postedAt")),
    views: item.views ?? null,
    likes: item.likes ?? null,
    replies: item.replies ?? null,
    reposts: item.reposts ?? null,
    quotes: item.quotes ?? null,
    bookmarks: item.bookmarks ?? null,
    authorFollowers: pick(item, "author_followers", "authorFollowers") ?? null,
    postType: pick(item, "post_type", "postType"),
    mediaType: pick(item, "media_type", "mediaType"),
    language: item.language ?? null,
  };
}

function toProfile(value: unknown): ProfileCandidate | null {
  if (!isRecord(value)) return null;
  const profile: ProfileCandidate = {
    handle: unmarked(value.handle),
    displayName: unmarked(pick(value, "display_name", "displayName")) ?? null,
    bio: unmarked(value.bio) ?? null,
    followers: value.followers ?? null,
    following: value.following ?? null,
    verifiedType: unmarked(pick(value, "verified_type", "verifiedType")) ?? null,
    userId: unmarked(pick(value, "user_id", "userId")) ?? null,
  };
  const shown = [profile.displayName, profile.bio, profile.followers, profile.following, profile.verifiedType, profile.userId];
  // A profile of which nothing was shown is not an observation of anything.
  return shown.some((field) => field !== null && field !== "") ? profile : null;
}

function toLeads(value: unknown): SearchLeads {
  const parsed = leadsNode.zod.safeParse(isRecord(value) ? value : {});
  if (!parsed.success) return { next_queries: [], related_topics: [], creators: [] };
  const creators: string[] = [];
  for (const raw of parsed.data.creators) {
    const handle = normalizeHandle(raw);
    if (handle && !creators.some((existing) => existing.toLowerCase() === handle.toLowerCase())) creators.push(handle);
  }
  return { next_queries: parsed.data.next_queries, related_topics: parsed.data.related_topics, creators };
}

function transcription(name: string, schema: JsonSchema, needs: { posts: boolean; profile: boolean }): OutputDef<SearchWire> {
  return {
    name,
    schema,
    parse(raw) {
      if (!isRecord(raw)) return { ok: false, issues: ["(root): expected an object"] };
      if (needs.posts && !Array.isArray(raw.posts)) return { ok: false, issues: ["posts: expected a list"] };
      if (needs.profile && !isRecord(raw.profile)) return { ok: false, issues: ["profile: expected an object"] };
      const posts: RawPostCandidate[] = [];
      for (const item of Array.isArray(raw.posts) ? raw.posts.slice(0, HARD_POST_LIMIT) : []) {
        const candidate = toCandidate(item);
        if (candidate) posts.push(candidate);
      }
      const notes = typeof raw.notes === "string" ? tidy(raw.notes, 1000, false) : "";
      return { ok: true, data: { posts, profile: toProfile(raw.profile), leads: toLeads(raw.leads), notes } };
    },
  };
}

function postLimit(maxPosts: number): number {
  return Math.min(HARD_POST_LIMIT, Math.max(1, Math.round(maxPosts)));
}

/** Discovery search: posts, leads for the strategist, and the searcher's notes. */
export function searchOutput(maxPosts: number): OutputDef<SearchWire> {
  const node = object({ posts: list(postNode, { max: postLimit(maxPosts) }), leads: leadsNode, notes: notesNode });
  return transcription("search_results", node.json, { posts: true, profile: false });
}

/** One account's recent posts plus its profile. */
export function timelineOutput(maxPosts: number): OutputDef<SearchWire> {
  const node = object({ profile: profileNode, posts: list(postNode, { max: postLimit(maxPosts) }), notes: notesNode });
  return transcription("account_timeline", node.json, { posts: true, profile: false });
}

/** Specific posts read again. */
export function postsOutput(maxPosts: number): OutputDef<SearchWire> {
  const node = object({ posts: list(postNode, { max: postLimit(maxPosts) }), notes: notesNode });
  return transcription("posts_read", node.json, { posts: true, profile: false });
}

/** One account's profile. */
export function profileOutput(): OutputDef<SearchWire> {
  const node = object({ profile: profileNode, notes: notesNode });
  return transcription("account_profile", node.json, { posts: false, profile: true });
}

/* ------------------------------------------------------------------------------------------------
 * Planning
 * ---------------------------------------------------------------------------------------------- */

const DATE = /^\d{4}-\d{2}-\d{2}$/;

function validDate(value: string | null): string | null {
  if (value === null || !DATE.test(value)) return null;
  const time = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value ? value : null;
}

function cleanHandles(values: readonly string[], max: number, keep: (handle: string) => boolean = () => true): string[] {
  const out: string[] = [];
  for (const raw of values) {
    const handle = normalizeHandle(raw);
    if (!handle || !keep(handle)) continue;
    if (!out.some((existing) => existing.toLowerCase() === handle.toLowerCase())) out.push(handle);
  }
  return out.slice(0, max);
}

function angleNode() {
  return object({
    key: text(60, "Short unique slug: lowercase letters, digits and hyphens", { line: true, allowEmpty: true }),
    purpose: text(160, "What this search is for, readable by the customer (max 160 characters)", { line: true }),
    intent: choice(AngleIntentSchema.options),
    instructions: text(1200, "For the searcher: what to look for and what to avoid (max 1200 characters)"),
    queries: textList(6, 200, "1-6 starting queries; X search operators allowed"),
    from_date: nullableText(10, "YYYY-MM-DD, only when this angle needs its own window; otherwise null", { line: true }),
    to_date: nullableText(10, "YYYY-MM-DD inclusive, only with from_date; otherwise null", { line: true }),
    allow_handles: textList(20, 40, "Search only these handles (without @); usually empty"),
    exclude_handles: textList(20, 40, "Leave these handles out (without @); usually empty"),
  });
}

type AngleWire = ReturnType<typeof angleNode> extends Node<infer W> ? W : never;

function slugKey(raw: string, fallback: string): string {
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[-_]+$/, "")
    .slice(0, 36);
  return slug.length >= 2 ? slug : fallback;
}

type AngleRules = {
  /** Keys already used in this run. New keys are made unique against them (and each other). */
  taken: Set<string>;
  lensFor: (intent: AngleIntent) => string | null;
  /** Which handles an angle may be restricted to. */
  mayAllow: (handle: string) => boolean;
  where: string;
};

function finishAngles(wire: readonly AngleWire[], rules: AngleRules, problems: string[]): Angle[] {
  const angles: Angle[] = [];
  wire.forEach((item, index) => {
    const base = slugKey(item.key, item.intent.replace(/_/g, "-"));
    let key = base;
    for (let n = 2; rules.taken.has(key); n++) key = `${base}-${n}`;
    rules.taken.add(key);

    let from = validDate(item.from_date);
    let to = validDate(item.to_date);
    if (from !== null && to !== null && from > to) [from, to] = [to, from];

    // The search tool accepts an allow list or an exclude list, never both. A restriction to named
    // accounts is the more specific wish, so it wins.
    const allow = cleanHandles(item.allow_handles, 20, rules.mayAllow);
    const exclude = allow.length > 0 ? [] : cleanHandles(item.exclude_handles, 20);

    const angle: Angle = {
      key,
      purpose: item.purpose,
      intent: item.intent,
      instructions: item.instructions,
      queries: item.queries,
      from_date: from,
      to_date: to,
      allow_handles: allow,
      exclude_handles: exclude,
      lens: rules.lensFor(item.intent),
    };
    const checked = AngleSchema.safeParse(angle);
    if (checked.success) angles.push(checked.data);
    else problems.push(...describeIssues(checked.error).map((issue) => `${rules.where}.${index}.${issue}`));
  });
  return angles;
}

function briefNode() {
  return object({
    objective: text(400, "One sentence restating the goal in the customer's terms (max 400 characters)", { line: true }),
    mode: choice(ResearchModeSchema.options),
    topic: object({
      name: text(80, 'Short generic subject name, e.g. "Technical SEO" (max 80 characters)', { line: true }),
      description: text(600, "What the subject covers, in one or two sentences", { allowEmpty: true }),
    }),
    relevance: object({
      scope: text(800, "What a post must be ABOUT to count as on topic"),
      include: textList(12, 160, "Sub-topics that count as on topic"),
      exclude: textList(12, 160, "Look-alike subjects that must be rejected"),
    }),
    audience: nullableText(300, "Who the customer wants to reach, or null if not stated"),
    window_days: whole(1, 365, "How many days back to look"),
    language: text(12, "Language code of the posts to find, e.g. en", { line: true, allowEmpty: true }),
    wants: list(choice(WantSchema.options), { min: 1, max: WantSchema.options.length }),
    handles: textList(20, 40, "Handles the customer named explicitly (without @); otherwise empty"),
    post_urls: textList(10, 300, "Post URLs the customer supplied; otherwise empty"),
    assumptions: textList(6, 240, "What was assumed because the question did not say"),
  });
}

const LANGUAGE = /^[a-z]{2,3}(-[a-z]{2,4})?$/;

function mentionTest(sources: readonly string[]): (handle: string) => boolean {
  const haystack = sources.join("\n").toLowerCase();
  // Handles contain only letters, digits and underscores, so they can be used in a pattern as they are.
  return (handle) => new RegExp(`(^|[^a-z0-9_])@?${handle.toLowerCase()}($|[^a-z0-9_])`).test(haystack);
}

/** The research plan: the brief and the first round of search angles. */
export function planOutput(input: Pick<PlanResearchInput, "question" | "maxAngles" | "previous" | "postUrl" | "mission">): OutputDef<PlanOutput> {
  const maxAngles = Math.min(12, Math.max(1, Math.round(input.maxAngles)));
  const node = object({ brief: briefNode(), angles: list(angleNode(), { min: 1, max: maxAngles }) });

  return define("research_plan", node, (wire, problems) => {
    const mission = input.mission;
    const previous = input.previous;
    const suppliedPost = input.postUrl ? parsePostUrl(input.postUrl) : null;

    // Only what the customer actually wrote (or the conversation already holds) may name an account or a post.
    const sources = [input.question, input.postUrl ?? "", previous?.summary ?? "", ...(previous?.brief.handles ?? []), ...(previous?.brief.post_urls ?? [])];
    const named = mentionTest(sources);
    const sourceText = sources.join("\n");

    const handles = mission ? [] : cleanHandles(wire.brief.handles, 20, named);

    const postUrls: string[] = [];
    const postIds = new Set<string>();
    const addPost = (url: string) => {
      const parsed = parsePostUrl(url);
      if (!parsed || postIds.has(parsed.id) || !sourceText.includes(parsed.id)) return;
      postIds.add(parsed.id);
      postUrls.push(url.trim());
    };
    if (!mission) {
      if (input.postUrl && suppliedPost) addPost(input.postUrl);
      for (const url of wire.brief.post_urls) addPost(url);
    }

    const language = wire.brief.language.toLowerCase();
    const brief: Brief = {
      objective: wire.brief.objective,
      mode: wire.brief.mode,
      topic: mission
        ? { name: cleanText(mission.topic.name, 80) || wire.brief.topic.name, description: cleanText(mission.topic.description, 600) }
        : wire.brief.topic,
      relevance:
        mission && mission.topic.scope.trim() !== ""
          ? {
              scope: cleanText(mission.topic.scope, 800),
              include: mission.topic.include.map((entry) => cleanText(entry, 160)).filter(Boolean).slice(0, 12),
              exclude: mission.topic.exclude.map((entry) => cleanText(entry, 160)).filter(Boolean).slice(0, 12),
            }
          : wire.brief.relevance,
      audience: wire.brief.audience,
      window_days: wire.brief.window_days,
      language: LANGUAGE.test(language) ? language : (previous?.brief.language ?? "en"),
      wants: [...new Set(wire.brief.wants)],
      handles,
      post_urls: postUrls.slice(0, 10),
      assumptions: wire.brief.assumptions,
    };
    const checked = BriefSchema.safeParse(brief);
    if (!checked.success) problems.push(...describeIssues(checked.error).map((issue) => `brief.${issue}`));

    const allowed = new Set([...handles, ...(suppliedPost?.handle ? [suppliedPost.handle] : [])].map((handle) => handle.toLowerCase()));
    const angles = finishAngles(
      wire.angles,
      {
        taken: new Set(),
        lensFor: (intent) => mission?.lensByIntent[intent] ?? null,
        mayAllow: (handle) => !mission && allowed.has(handle.toLowerCase()),
        where: "angles",
      },
      problems,
    );

    if (mission && mission.intents.length <= maxAngles) {
      const missing = mission.intents.filter((intent) => !angles.some((angle) => angle.intent === intent));
      if (missing.length > 0) problems.push(`angles: add an angle for each required intent (missing: ${missing.join(", ")})`);
    }
    return { brief: checked.success ? checked.data : brief, angles };
  });
}

/** The strategist's decision after a round that was not sufficient. */
export function refinementOutput(input: { maxAngles: number; takenKeys: readonly string[] }): OutputDef<RefinementOutput> {
  const maxAngles = Math.min(12, Math.max(1, Math.round(input.maxAngles)));
  const node = object({
    diagnosis: text(600, "One or two plain sentences for the customer: what fell short and what will change"),
    angles: list(angleNode(), { max: maxAngles }),
    stop: flag("True when further searching will not help"),
    stop_reason: nullableText(300, "Why searching should stop; null when it continues"),
  });

  return define("research_refinement", node, (wire, problems) => {
    const angles = wire.stop
      ? []
      : finishAngles(wire.angles, { taken: new Set(input.takenKeys), lensFor: () => null, mayAllow: () => true, where: "angles" }, problems);
    // Continuing without a single new search is not a plan: that is a stop.
    const stop = wire.stop || angles.length === 0;
    return { diagnosis: wire.diagnosis, angles, stop, stop_reason: stop ? wire.stop_reason : null };
  });
}

/* ------------------------------------------------------------------------------------------------
 * Judgement
 * ---------------------------------------------------------------------------------------------- */

function knownOnce<T extends { alias: string }>(items: readonly T[], allowed: readonly string[]): T[] {
  const permitted = new Set(allowed);
  const seen = new Set<string>();
  return items.filter((item) => {
    if (!permitted.has(item.alias) || seen.has(item.alias)) return false;
    seen.add(item.alias);
    return true;
  });
}

function judgementItem(aliases: readonly string[]) {
  return object({
    alias: aliasRef(aliases),
    reason: text(300, "A few words: what the post is about", { allowEmpty: true }),
    off_topic_kind: nullableText(60, 'Short label when off topic, e.g. "different meaning of the word", "promotion", "unrelated"; null when on topic', { line: true }),
    relevance: score("0 = unrelated, 1 = squarely about the subject"),
  });
}

/** Relevance of each supplied post. Judgements for aliases that were not supplied are dropped. */
export function relevanceOutput(aliases: readonly string[]): OutputDef<{ judgements: RelevanceJudgement[] }> {
  // The schema asks for exactly one judgement per post. The reader is more forgiving: a count that
  // is off is no reason to discard the judgements that did come back.
  const strict = object({ judgements: list(judgementItem(aliases), { min: aliases.length, max: Math.max(aliases.length, 1) }) });
  const lenient = object({ judgements: list(judgementItem(aliases), { max: HARD_POST_LIMIT }) });
  return define("relevance_judgements", { json: strict.json, zod: lenient.zod }, (wire, problems) => {
    const judgements = knownOnce(wire.judgements, aliases);
    if (aliases.length > 0 && judgements.length === 0) problems.push("judgements: judge every supplied post, using its alias exactly as given");
    return { judgements };
  });
}

const AUDIENCE_SIGNALS = ["complaint", "question", "desire", "objection", "none"] as const;

function analysisItem(aliases: readonly string[]) {
  return object({
    alias: aliasRef(aliases),
    summary: nullableText(300, "One sentence: what the post says"),
    hook: nullableText(300, "How it opens and earns attention"),
    hook_type: nullableText(60, 'e.g. "question", "bold claim", "statistic", "story", "how-to", "list", "contrarian"', { line: true }),
    format: nullableText(60, 'e.g. "single post", "thread", "image", "video", "link", "poll"', { line: true }),
    angle: nullableText(200, "The point of view or framing it takes"),
    emotion: nullableText(60, "The main emotion it plays on", { line: true }),
    narrative: nullableText(200, "How the argument or story is built"),
    content_type: nullableText(60, 'e.g. "tutorial", "opinion", "case study", "news", "question", "promotion", "humour"', { line: true }),
    audience_signal: nullableChoice(AUDIENCE_SIGNALS, "What the author voices as a member of the audience, if anything"),
    controversy: nullableScore("0 = nobody would object, 1 = highly divisive"),
    is_promotional: nullableFlag("True when the post mainly sells something"),
  });
}

/** How each supplied post is constructed. Analyses for aliases that were not supplied are dropped. */
export function analysisOutput(aliases: readonly string[]): OutputDef<{ analyses: PostAnalysisDraft[] }> {
  const strict = object({ analyses: list(analysisItem(aliases), { min: aliases.length, max: Math.max(aliases.length, 1) }) });
  const lenient = object({ analyses: list(analysisItem(aliases), { max: HARD_POST_LIMIT }) });
  return define("post_analyses", { json: strict.json, zod: lenient.zod }, (wire, problems) => {
    const analyses: PostAnalysisDraft[] = knownOnce(wire.analyses, aliases).map((item) => ({
      alias: item.alias,
      hook: item.hook,
      hook_type: item.hook_type,
      format: item.format,
      angle: item.angle,
      emotion: item.emotion,
      narrative: item.narrative,
      content_type: item.content_type,
      audience_signal: item.audience_signal,
      controversy: item.controversy,
      is_promotional: item.is_promotional,
      summary: item.summary,
    }));
    if (aliases.length > 0 && analyses.length === 0) problems.push("analyses: analyse every supplied post, using its alias exactly as given");
    return { analyses };
  });
}

/* ------------------------------------------------------------------------------------------------
 * Writing
 * ---------------------------------------------------------------------------------------------- */

const VOICE_KINDS = ["frustration", "question", "desire", "objection", "belief"] as const;

type EvidenceRef = Pick<EvidenceItem, "alias" | "handle" | "role">;

/** Aliases that may support a claim about what performs: examples and emerging posts, never ordinary discussion. */
function proofAliases(evidence: readonly EvidenceRef[]): string[] {
  return evidence.filter((item) => item.role !== "discussion").map((item) => item.alias);
}

function handlesOf(evidence: readonly EvidenceRef[], aliases: readonly string[]): string[] {
  const wanted = new Set(aliases);
  const handles: string[] = [];
  for (const item of evidence) {
    if (wanted.has(item.alias) && !handles.some((handle) => handle.toLowerCase() === item.handle.toLowerCase())) handles.push(item.handle);
  }
  return handles;
}

function handleRef(handles: readonly string[], description?: string): Node<string> {
  return {
    json: described(handles.length > 0 ? { type: "string", enum: [...handles] } : { type: "string" }, description),
    zod: z.string().transform((value) => {
      const wanted = value.trim().replace(/^@+/, "").toLowerCase();
      return handles.find((handle) => handle.toLowerCase() === wanted) ?? "";
    }),
  };
}

const ALIAS_MENTION = /(\s*)\[\s*([PF]\d{1,3}(?:\s*[,;]\s*[PF]\d{1,3})*)\s*\]/gi;

/** Remove bracketed references such as "[P9]" that point at nothing the request supplied. */
function scrubMentions(value: string, known: ReadonlySet<string>): string {
  if (!value.includes("[")) return value;
  return value.replace(ALIAS_MENTION, (_match, space: string, inner: string) => {
    const kept = inner
      .split(/[,;]/)
      .map((part) => part.trim().toUpperCase())
      .filter((part) => known.has(part));
    return kept.length > 0 ? `${space}[${kept.join(", ")}]` : "";
  });
}

function mapStrings<T>(value: T, change: (text: string) => string): T {
  if (typeof value === "string") return change(value) as T;
  if (Array.isArray(value)) return value.map((item) => mapStrings(item, change)) as T;
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value)) out[key] = mapStrings(inner, change);
    return out as T;
  }
  return value;
}

function dedupeBy<T>(items: readonly T[], key: (item: T) => string): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const k = key(item).toLowerCase();
    if (k === "" || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** Sections that depend on a set of aliases are forced empty when that set is empty. */
function capFor(aliases: readonly string[], max: number): number {
  return aliases.length > 0 ? max : 0;
}

/**
 * The written part of a research report.
 *
 * Which posts may support what: findings, patterns, trends, opportunities and creators may only
 * cite examples and emerging posts (every post in "audience_voice" research, which is about what
 * people say); audience insights and debates may cite any supplied post.
 */
export function reportOutput(input: { mode: Brief["mode"]; evidence: readonly EvidenceRef[] }): OutputDef<ReportDraft> {
  const all = input.evidence.map((item) => item.alias);
  const proof = input.mode === "audience_voice" ? all : proofAliases(input.evidence);
  const handles = handlesOf(input.evidence, proof);
  const cite = (aliases: readonly string[]) => refs(aliases, { min: 1, max: MAX_REPORT_REFS, description: "Aliases of the posts this rests on" });

  // Items first, the overall answer and headline last: the model weighs the evidence before it concludes.
  const node = object({
    key_findings: list(
      object({ title: text(140, "Max 140 characters", { line: true }), detail: text(1500, "Two to four plain sentences, with [P#] references"), evidence: cite(proof) }),
      { max: capFor(proof, 6) },
    ),
    patterns: list(
      object({
        name: text(120, "Max 120 characters", { line: true }),
        kind: choice(PatternKindSchema.options),
        observed: text(1000, "What can be seen in the posts (fact)"),
        interpretation: text(1000, "Why it may be working (interpretation, worded as a possibility)"),
        evidence: cite(proof),
      }),
      { max: capFor(proof, 6) },
    ),
    trends: list(
      object({ name: text(120, "Max 120 characters", { line: true }), description: text(1000, "What seems to be growing and what that rests on"), evidence: cite(proof) }),
      { max: capFor(proof, 4) },
    ),
    audience: list(object({ insight: text(800, "What people say, ask, want or object to"), kind: choice(VOICE_KINDS), evidence: cite(all) }), { max: capFor(all, 6) }),
    debates: list(
      object({ topic: text(160, "Max 160 characters", { line: true }), positions: textList(4, 300, "Two to four positions people take"), evidence: cite(all) }),
      { max: capFor(all, 4) },
    ),
    opportunities: list(
      object({
        title: text(140, "Max 140 characters", { line: true }),
        topic: text(200, "What the content is about"),
        hook: text(400, "An opening line written fresh — never a source post's wording"),
        format: text(200, "The format to use"),
        audience: text(300, "Who it is for"),
        why: text(800, "Why this is an opportunity, tied to the evidence"),
        original_angle: text(800, "How to make it the customer's own rather than a copy"),
        evidence: cite(proof),
      }),
      { max: capFor(proof, 5) },
    ),
    creators: list(
      object({ handle: handleRef(handles, "Handle from the evidence, without @"), why: text(600, "Why this account is worth learning from"), evidence: cite(proof) }),
      { max: capFor(handles, 6) },
    ),
    limitations: textList(6, 300, "What this research could not establish"),
    followups: textList(5, 200, "Natural next questions (max 5)"),
    answer: text(6000, "The direct answer: short paragraphs, plain language, [P#] references"),
    headline: text(160, "One line (max 160 characters)", { line: true }),
  });

  return define("research_report", node, (wire, problems) => {
    const known = new Set(all.map((alias) => alias.toUpperCase()));
    const clean = mapStrings(wire, (value) => scrubMentions(value, known));
    const draft: ReportDraft = {
      headline: clean.headline,
      answer: clean.answer,
      key_findings: clean.key_findings,
      patterns: clean.patterns,
      trends: clean.trends,
      audience: clean.audience,
      debates: clean.debates,
      opportunities: clean.opportunities,
      creators: dedupeBy(clean.creators, (creator) => creator.handle),
      limitations: clean.limitations,
      followups: clean.followups,
    };
    const checked = ReportDraftSchema.safeParse(draft);
    if (!checked.success) problems.push(...describeIssues(checked.error));
    return checked.success ? checked.data : draft;
  });
}

/** Where a follow-up message goes. */
export function routeOutput(input: { message: string }): OutputDef<RouteOutput> {
  const node = object({
    reason: text(300, "One short sentence: why this route", { allowEmpty: true }),
    route: choice(["answer", "research", "content"]),
    research_question: nullableText(600, 'For "research": the complete standalone question to investigate; otherwise null'),
    content: nullable(
      object({
        kind: choice(DraftKindSchema.options),
        platform: choice(DraftPlatformSchema.options),
        request: text(600, "What to produce, in one sentence with the relevant constraints"),
        count: nullableWhole(1, 31, "How many items the customer asked for; null if not stated"),
      }),
      'For "content": what to produce; otherwise null',
    ),
  });

  return define("message_route", node, (wire): RouteOutput => {
    const message = cleanText(input.message, 600);
    if (wire.route === "research") {
      return { route: "research", reason: wire.reason, research_question: wire.research_question ?? message, content: null };
    }
    if (wire.route === "content") {
      const content: NonNullable<RouteOutput["content"]> = wire.content ?? { kind: "post", platform: "any", request: message, count: null };
      return { route: "content", reason: wire.reason, research_question: null, content };
    }
    return { route: "answer", reason: wire.reason, research_question: null, content: null };
  });
}

/** An answer to a follow-up from evidence already gathered. */
export function answerOutput(aliases: readonly string[]): OutputDef<AnswerDraft> {
  const node = object({
    text: text(6000, "The answer: short plain paragraphs, with [P#] references where it relies on posts"),
    evidence: refs(aliases, { max: MAX_REPORT_REFS, description: "Aliases of the posts the answer relies on" }),
    followups: textList(5, 200, "Up to three useful next questions"),
    needs_research: flag("True when the evidence supplied cannot answer this and new research is needed"),
  });
  return define("followup_answer", node, (wire) => {
    const known = new Set(aliases.map((alias) => alias.toUpperCase()));
    return { text: scrubMentions(wire.text, known), evidence: wire.evidence, followups: wire.followups, needs_research: wire.needs_research };
  });
}

/** Original content drafts grounded in the supplied evidence. */
export function contentOutput(input: { aliases: readonly string[]; count: number }): OutputDef<ContentDraft> {
  const count = Math.min(31, Math.max(1, Math.round(input.count)));
  const node = object({
    items: list(
      object({
        label: text(80, 'Short label, e.g. "Option 1" or "Monday" (max 80 characters)', { line: true }),
        body: text(12_000, "The content itself, ready to use"),
        notes: nullableText(1500, "Production notes (visual direction, shot list, timing); null if none"),
        evidence: refs(input.aliases, { max: MAX_REPORT_REFS, description: "Aliases of the posts that informed this item" }),
      }),
      { min: 1, max: count },
    ),
    rationale: text(600, "One or two sentences: how the drafts use the research", { allowEmpty: true }),
    title: text(120, "Short title for this set of drafts", { line: true }),
  });
  return define("content_drafts", node, (wire, problems) => {
    const items: ContentDraft["items"] = [];
    for (const [index, item] of wire.items.entries()) {
      const checked = DraftItemSchema.safeParse(item);
      if (checked.success) items.push(checked.data);
      else problems.push(...describeIssues(checked.error).map((issue) => `items.${index}.${issue}`));
    }
    return { title: wire.title, items, rationale: wire.rationale };
  });
}

/** Generic subjects distilled from what a customer said they care about. */
export function topicsOutput(max: number): OutputDef<ResolveTopicsOutput> {
  const limit = Math.min(12, Math.max(1, Math.round(max)));
  const node = object({
    topics: list(
      object({
        name: text(80, 'Generic subject name, e.g. "Technical SEO" (max 80 characters)', { line: true }),
        description: text(600, "What the subject covers, in one or two sentences", { allowEmpty: true }),
        scope: text(800, "What a post must be ABOUT to count as on topic"),
        include: textList(12, 160, "Sub-topics that count"),
        exclude: textList(12, 160, "Look-alike subjects to reject"),
      }),
      // No minimum: a text that names no usable subject is answered with an empty list, not a guess.
      { max: limit },
    ),
    focus_summary: text(600, "One short paragraph on what this customer does and cares about", { allowEmpty: true }),
  });
  return define("topics", node, (wire) => ({ topics: dedupeBy(wire.topics, (topic) => topic.name), focus_summary: wire.focus_summary }));
}

/**
 * One background lens. Which posts a lens may cite: standouts need a proven example; momentum,
 * creators and patterns may cite examples and emerging posts; voices, debates and opportunities
 * may cite any supplied post.
 */
export function lensOutput(input: { lens: LensKey; evidence: readonly EvidenceRef[]; max: number }): OutputDef<LensDraft> {
  const max = Math.min(12, Math.max(1, Math.round(input.max)));
  const all = input.evidence.map((item) => item.alias);
  const proof = proofAliases(input.evidence);
  const examples = input.evidence.filter((item) => item.role === "example").map((item) => item.alias);
  const cite = (aliases: readonly string[]) => refs(aliases, { min: 1, max: MAX_FINDING_REFS, description: "Aliases of the posts this rests on" });
  const withEvidence = <T extends { evidence: string[] }>(items: readonly T[]): T[] => items.filter((item) => item.evidence.length > 0);

  switch (input.lens) {
    case "standouts": {
      const node = object({
        items: list(
          object({
            alias: aliasRef(examples),
            title: text(140, "What this post is, in a few words (max 140 characters)", { line: true }),
            takeaway: text(600, "Why it matters to someone creating on this subject (interpretation)"),
          }),
          { max: capFor(examples, max) },
        ),
      });
      return define("lens_standouts", node, (wire): LensDraft => ({ lens: "standouts", items: knownOnce(wire.items, examples) }));
    }
    case "momentum": {
      const node = object({
        themes: list(
          object({ name: text(120, "Generic name of the theme (max 120 characters)", { line: true }), description: text(800, "What seems to be gaining and what that rests on"), evidence: cite(proof) }),
          { max: capFor(proof, max) },
        ),
      });
      return define("lens_momentum", node, (wire): LensDraft => ({ lens: "momentum", themes: withEvidence(wire.themes) }));
    }
    case "voices": {
      const node = object({
        insights: list(
          object({ title: text(140, "Max 140 characters", { line: true }), insight: text(800, "What people say, ask, want or object to"), kind: choice(VOICE_KINDS), evidence: cite(all) }),
          { max: capFor(all, max) },
        ),
      });
      return define("lens_voices", node, (wire): LensDraft => ({ lens: "voices", insights: withEvidence(wire.insights) }));
    }
    case "debates": {
      const node = object({
        debates: list(
          object({ topic: text(160, "What is contested (max 160 characters)", { line: true }), positions: textList(4, 300, "Two to four positions people take"), evidence: cite(all) }),
          { max: capFor(all, max) },
        ),
      });
      return define("lens_debates", node, (wire): LensDraft => ({ lens: "debates", debates: withEvidence(wire.debates) }));
    }
    case "creators": {
      const handles = handlesOf(input.evidence, proof);
      const node = object({
        creators: list(
          object({ handle: handleRef(handles, "Handle from the evidence, without @"), why: text(600, "Why this account is worth watching, from its posts here"), evidence: cite(proof) }),
          { max: capFor(handles, max) },
        ),
      });
      return define("lens_creators", node, (wire): LensDraft => ({ lens: "creators", creators: dedupeBy(withEvidence(wire.creators), (creator) => creator.handle) }));
    }
    case "patterns": {
      const node = object({
        patterns: list(
          object({
            name: text(120, "Max 120 characters", { line: true }),
            kind: choice(PatternKindSchema.options),
            observed: text(1000, "What can be seen in the posts (fact)"),
            interpretation: text(1000, "Why it may be working (interpretation, worded as a possibility)"),
            evidence: cite(proof),
          }),
          { max: capFor(proof, max) },
        ),
      });
      return define("lens_patterns", node, (wire): LensDraft => ({ lens: "patterns", patterns: withEvidence(wire.patterns) }));
    }
    case "opportunities": {
      const node = object({
        opportunities: list(
          object({
            title: text(140, "Max 140 characters", { line: true }),
            topic: text(200, "What the content is about"),
            hook: text(400, "An opening line written fresh — never a source post's wording"),
            format: text(200, "The format to use"),
            audience: text(300, "Who it is for"),
            why: text(800, "Why this is an opportunity, tied to the evidence"),
            original_angle: text(800, "How to make it one's own rather than a copy"),
            evidence: cite(all),
          }),
          { max: capFor(all, max) },
        ),
      });
      return define("lens_opportunities", node, (wire): LensDraft => ({ lens: "opportunities", opportunities: withEvidence(wire.opportunities) }));
    }
  }
}

/** The personal daily briefing, chosen from supplied findings (aliases F1…Fn). */
export function briefOutput(findingAliases: readonly string[]): OutputDef<BriefDraft> {
  const node = object({
    know: list(object({ finding: aliasRef(findingAliases), line: text(400, "One sentence: what to know and why it matters to this customer") }), {
      max: capFor(findingAliases, 6),
    }),
    create: list(
      object({
        title: text(140, "Max 140 characters", { line: true }),
        idea: text(800, "What to make, in two or three sentences"),
        hook: text(400, "An opening line written fresh"),
        format: text(200, "The format to use"),
        findings: refs(findingAliases, { min: 1, max: 4, description: "Aliases of the findings this idea builds on" }),
      }),
      { max: capFor(findingAliases, 4) },
    ),
    headline: text(400, "One or two sentences: the most important thing today"),
  });
  return define("daily_briefing", node, (wire) => {
    const permitted = new Set(findingAliases);
    return {
      headline: wire.headline,
      know: wire.know.filter((item) => permitted.has(item.finding)),
      create: wire.create.filter((item) => item.findings.length > 0),
    };
  });
}

/** A creator report: what works for one account, from its own measured posts. */
export function gradeOutput(aliases: readonly string[]): OutputDef<GradeDraft> {
  const cite = (min: number) => refs(aliases, { min, max: MAX_FINDING_REFS, description: "Aliases of the account's posts this rests on" });
  const node = object({
    what_works: list(object({ observation: text(600, "What this account's stronger posts have in common"), evidence: cite(1) }), { max: capFor(aliases, 5) }),
    strengths: list(object({ point: text(400, "A strength visible in the posts or the measured facts"), evidence: cite(0) }), { max: 5 }),
    improvements: list(object({ point: text(400, "Something specific to try or change"), evidence: cite(0) }), { max: 5 }),
    themes: textList(8, 80, "Subjects the account keeps returning to"),
    recommendations: textList(6, 300, "Concrete next steps"),
    summary: text(1500, "A short, honest overall reading"),
    headline: text(160, "One line (max 160 characters)", { line: true }),
  });
  return define("creator_report", node, (wire) => {
    const known = new Set(aliases.map((alias) => alias.toUpperCase()));
    return mapStrings(
      {
        headline: wire.headline,
        summary: wire.summary,
        what_works: wire.what_works.filter((item) => item.evidence.length > 0),
        strengths: wire.strengths,
        improvements: wire.improvements,
        themes: wire.themes,
        recommendations: wire.recommendations,
      },
      (value) => scrubMentions(value, known),
    );
  });
}

/* ------------------------------------------------------------------------------------------------
 * Self-check
 * ---------------------------------------------------------------------------------------------- */

const ALLOWED_KEYWORDS = new Set(["type", "description", "properties", "required", "additionalProperties", "items", "enum", "anyOf", "minItems", "maxItems", "minimum", "maximum"]);
const PLAIN_TYPES = new Set(["object", "array", "string", "number", "integer", "boolean", "null"]);

/**
 * Check a JSON Schema against the structured-output rules this module promises to follow.
 * Returns one line per violation (empty = clean). Used by the unit tests on every schema above.
 */
export function lintJsonSchema(schema: unknown, path = "$"): string[] {
  if (!isRecord(schema)) return [`${path}: a schema must be an object`];
  const problems: string[] = [];
  for (const key of Object.keys(schema)) {
    if (!ALLOWED_KEYWORDS.has(key)) problems.push(`${path}: keyword "${key}" is not used by this application`);
  }

  if (schema.anyOf !== undefined) {
    const options = schema.anyOf;
    if (schema.type !== undefined) problems.push(`${path}: "anyOf" and "type" together`);
    if (!Array.isArray(options) || options.length !== 2 || !isRecord(options[1]) || options[1].type !== "null") {
      problems.push(`${path}: "anyOf" must be [<schema>, {"type":"null"}]`);
    } else {
      problems.push(...lintJsonSchema(options[0], `${path}.anyOf[0]`));
    }
    return problems;
  }

  if (typeof schema.type !== "string" || !PLAIN_TYPES.has(schema.type)) {
    problems.push(`${path}: "type" must be one plain type name`);
    return problems;
  }
  if (schema.enum !== undefined) {
    if (!Array.isArray(schema.enum) || schema.enum.length === 0) problems.push(`${path}: "enum" must not be empty`);
    else if (new Set(schema.enum).size !== schema.enum.length) problems.push(`${path}: "enum" repeats a value`);
  }
  if (schema.type === "object") {
    if (!isRecord(schema.properties)) {
      problems.push(`${path}: an object needs "properties"`);
      return problems;
    }
    const keys = Object.keys(schema.properties);
    const required = Array.isArray(schema.required) ? schema.required : [];
    if (required.length !== keys.length || keys.some((key) => !required.includes(key))) problems.push(`${path}: every property must be required`);
    if (schema.additionalProperties !== false) problems.push(`${path}: "additionalProperties" must be false`);
    for (const key of keys) problems.push(...lintJsonSchema(schema.properties[key], `${path}.${key}`));
  }
  if (schema.type === "array") {
    if (!isRecord(schema.items)) problems.push(`${path}: "items" must be one schema`);
    else problems.push(...lintJsonSchema(schema.items, `${path}[]`));
    const min = schema.minItems;
    const max = schema.maxItems;
    if (typeof min === "number" && typeof max === "number" && min > max) problems.push(`${path}: "minItems" exceeds "maxItems"`);
  }
  return problems;
}
