import "server-only";

/**
 * The offline research provider, for local end-to-end tests (INTEL_FAKE_PROVIDER=1, never in production).
 *
 * It implements every operation of `ResearchProvider` without any network access, and its answers
 * depend only on what it is asked: the same request always yields the same posts, the same numbers
 * and the same writing. The clock is read for two things only — to stamp when an answer was
 * "observed", and to leave out posts whose publish time has not arrived yet.
 *
 * The world it describes is small and obviously synthetic:
 *   - Every subject has the same cast of accounts, named `demo_<subject>_<name>`: three large ones,
 *     four mid-sized ones, five small ones, a few ordinary people and two that only look related.
 *   - An account's follower count and its usual reach follow from its handle alone, so a search
 *     today and a timeline tomorrow agree about who the account is. As with the real search tool,
 *     a post never shows its author's follower count: only the profile that comes with a timeline
 *     or profile request does.
 *   - A post id is a valid X post id whose encoded publish time lies inside the requested window.
 *     Its low bits carry what kind of post it is, so the same post has the same numbers whenever
 *     and however it is read again.
 *   - A post that is read again comes back as the post that was shown: the same author and the
 *     same text, whatever the request claims about it. What was shown is remembered in memory, so
 *     this holds for the life of the process; after a restart the numbers still agree, and the
 *     text is a short stand-in.
 *   - A search returns a realistic mix: a few posts far above their author's usual, strong posts
 *     from large accounts, young posts, many ordinary ones, a few off-topic look-alikes and some
 *     posts without a view count.
 *
 * Every request writes its provider_calls row (model "fake", cost 0, cost source "unknown").
 */
import { ProviderError } from "@/lib/errors";
import { isValidPostId, normalizeHandle, parsePostUrl, postIdToDate } from "@/lib/intel/snowflake";
import { CLASSIFICATION_LABEL } from "@/lib/intel/types";
import { cleanText, type RawPostCandidate } from "@/lib/intel/validate";
import type { AngleIntent, DraftKind, DraftPlatform, EvidenceItem, ResearchMode, Want } from "@/lib/research/types";
import { EMPTY_USAGE, type UsageSummary } from "./client";
import { fingerprint, recordCall, searchFingerprint } from "./ledger";
import {
  analysisOutput,
  answerOutput,
  briefOutput,
  contentOutput,
  gradeOutput,
  lensOutput,
  planOutput,
  refinementOutput,
  relevanceOutput,
  reportOutput,
  routeOutput,
  topicsOutput,
  type OutputDef,
} from "./schemas";
import type {
  AnalyseLensInput,
  AnalysePostsInput,
  AnswerFollowUpInput,
  CallContext,
  FetchPostsInput,
  FetchTimelineInput,
  GradeCreatorInput,
  JudgeRelevanceInput,
  Operation,
  OpResult,
  PlanRefinementInput,
  PlanResearchInput,
  ProfileCandidate,
  ResearchProvider,
  ResolveTopicsInput,
  RouteMessageInput,
  SearchOutcome,
  SearchPostsInput,
  ToolCallRecord,
  WriteBriefInput,
  WriteContentInput,
  WriteReportInput,
} from "./types";

export const FAKE_MODEL = "fake";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
/** Same epoch as src/lib/intel/snowflake.ts: a post id is (milliseconds since this moment) << 22, plus 22 low bits. */
const X_EPOCH_MS = 1288834974657;
/** A post younger than this cannot have been retrieved yet. */
const PUBLISH_MARGIN_MS = 10 * 60_000;

/* ------------------------------------------------------------------------------------------------
 * Test hooks
 * ---------------------------------------------------------------------------------------------- */

let latencyOn = true;
let clock: () => Date = () => new Date();

/**
 * The posts this process has already shown, by id: who wrote each one and what it says.
 *
 * On X a post that is read again is the same post — same author, same text — whatever the reader
 * believes about it. A post's text here depends on the search that found it, which its id alone
 * cannot give back, so what was shown is remembered. The record lives in memory only and is
 * bounded; a post this process never showed is answered from the request alone (see buildPosts).
 */
const shown = new Map<string, { handle: string; text: string; language: string }>();
const SHOWN_LIMIT = 20_000;

/**
 * Test hook: switch the simulated delay off and/or pin the clock. Call without arguments to restore
 * the defaults and start a fresh world in which no post has been shown yet.
 */
export function configureFake(options: { latency?: boolean; now?: (() => Date) | null } = {}): void {
  latencyOn = options.latency ?? true;
  clock = options.now ?? (() => new Date());
  if (options.latency === undefined && options.now === undefined) shown.clear();
}

/* ------------------------------------------------------------------------------------------------
 * Determinism: every "random" choice is a hash of the request
 * ---------------------------------------------------------------------------------------------- */

/** FNV-1a (32 bit) with a final mix, so that seeds differing in one character land far apart. */
function hash32(seed: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/** A number in [0, 1) that depends only on the seed. */
function unit(seed: string): number {
  return hash32(seed) / 4_294_967_296;
}

function between(min: number, max: number, seed: string): number {
  return min + (max - min) * unit(seed);
}

function clampInt(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(Number.isFinite(value) ? value : min)));
}

/* ------------------------------------------------------------------------------------------------
 * Words
 * ---------------------------------------------------------------------------------------------- */

const SMALL_WORDS = new Set("a an the and or but of in on at to for from with about into over by vs via is are was were be been am it its this that these those".split(" "));

/** Words of a question that say nothing about its subject. */
const QUESTION_WORDS = new Set(
  (
    "do does did doing done have has had what whats which who whom whose why how when where i me my we our us you your they them their there here " +
    "s t re can could should would will shall may might must not no yes any some all most more many much very really just also so than then too " +
    "find show tell give get look looking see want need know learn working works work worked best top good great popular viral trending trend trends " +
    "emerging rising latest recent recently new now right today currently lately week weeks month months year years day days last past next people " +
    "person anyone everyone saying say says said talking talk asking ask think thinking post posts posting tweet tweets thread threads content x twitter " +
    "creators creator accounts account follow following examples example ideas idea performing perform performs performance well going happening around " +
    "please hi hello hey like kind kinds type types things thing stuff lot lots big small being discussed discuss " +
    "run runs running care cares help helps helping sell sells selling own owns love loves interested interest focus focused mainly mostly especially"
  ).split(" "),
);

function oneLine(text: string, max: number): string {
  const flat = cleanText(text, max * 4).replace(/\s+/g, " ").trim();
  return flat.length > max ? flat.slice(0, max).trimEnd() : flat;
}

function tokens(text: string): string[] {
  return (
    text
      .toLowerCase()
      .replace(/https?:\/\/\S+/g, " ")
      .replace(/@\w+/g, " ")
      .match(/[a-z0-9][a-z0-9+#-]*/g) ?? []
  );
}

/** The words that carry a subject name: everything but articles and prepositions. */
function subjectWords(name: string): string[] {
  return tokens(name).filter((word) => word.length >= 2 && !SMALL_WORDS.has(word));
}

const ACRONYMS = new Set("seo sem ppc ai ml ux ui crm cro pr hr vc nft api saas llm roi kpi diy smb gtm ugc cpa cpc ctr dtc ev vr ar".split(" "));

function titleWord(word: string): string {
  return ACRONYMS.has(word) || /\d/.test(word) ? word.toUpperCase() : word.charAt(0).toUpperCase() + word.slice(1);
}

/** A generic subject name from free text: its first few meaningful words. */
function subjectFrom(text: string): string {
  const kept = tokens(text).filter((word) => word.length >= 2 && !SMALL_WORDS.has(word) && !QUESTION_WORDS.has(word));
  const name = kept.slice(0, 3).map(titleWord).join(" ");
  return name === "" ? "General interest" : name.slice(0, 80);
}

/** The short tag a subject's accounts are named after: its last word of six letters or fewer. */
function tagFor(topic: string): string {
  const words = subjectWords(topic)
    .map((word) => word.replace(/[^a-z0-9]/g, ""))
    .filter((word) => word.length >= 2);
  const short = [...words].reverse().find((word) => word.length <= 6);
  if (short) return short;
  const last = words[words.length - 1];
  return last ? last.slice(0, 6) : "topic";
}

function refsText(aliases: readonly string[]): string {
  return aliases.map((alias) => `[${alias}]`).join("");
}

/* ------------------------------------------------------------------------------------------------
 * Accounts
 * ---------------------------------------------------------------------------------------------- */

type Size = "large" | "medium" | "small" | "tiny";

type Account = {
  handle: string;
  size: Size;
  followers: number;
  /** What a normal post by this account reaches. */
  usualViews: number;
  displayName: string;
  /** The subject tag in the handle, for demo accounts. */
  tag: string | null;
};

const CREATORS: ReadonlyArray<{ name: string; size: Size }> = [
  { name: "ana", size: "large" },
  { name: "ben", size: "medium" },
  { name: "cho", size: "small" },
  { name: "dev", size: "medium" },
  { name: "eli", size: "small" },
  { name: "fay", size: "large" },
  { name: "gus", size: "medium" },
  { name: "hal", size: "small" },
  { name: "ivy", size: "medium" },
  { name: "jon", size: "small" },
  { name: "kai", size: "large" },
  { name: "lux", size: "small" },
];
/** Ordinary people: the audience speaking in its own words. */
const AUDIENCE = ["ray", "sam", "tia", "uma", "vic", "wes"] as const;
/** Accounts whose posts share words with the subject but are about something else. */
const LOOKALIKES = ["ozz", "pip"] as const;

/**
 * How big the accounts of each size are, and what a normal post of theirs reaches: a range of
 * views, or (for small accounts) a share of the follower count.
 */
const SIZES: Record<Size, { followers: [number, number]; usual: { views: [number, number] } | { perFollower: [number, number] } }> = {
  large: { followers: [150_000, 600_000], usual: { views: [16_000, 50_000] } },
  medium: { followers: [12_000, 80_000], usual: { views: [2_000, 6_000] } },
  // A small account's posts usually reach about as many people as follow it. A young post seen by
  // a little more than twice the followers is then an early signal — well above normal, yet short
  // of a breakout — which shows once the account's profile (its follower count) has been read.
  small: { followers: [600, 4_200], usual: { perFollower: [1.0, 1.2] } },
  tiny: { followers: [60, 500], usual: { views: [80, 260] } },
};

/** Everything about an account follows from its handle. */
function accountFor(handle: string): Account {
  const key = handle.toLowerCase();
  const demo = /^demo_([a-z0-9]{1,6})_([a-z]{3})$/.exec(key);
  let size: Size;
  const known = demo ? CREATORS.find((creator) => creator.name === demo[2]) : undefined;
  if (known) size = known.size;
  else if (demo && (AUDIENCE as readonly string[]).includes(demo[2])) size = "tiny";
  else if (demo && (LOOKALIKES as readonly string[]).includes(demo[2])) size = "small";
  else {
    const roll = unit(`${key}|size`);
    size = roll < 0.5 ? "small" : roll < 0.85 ? "medium" : "large";
  }
  const range = SIZES[size];
  const followers = Math.round(between(range.followers[0], range.followers[1], `${key}|followers`));
  const usualViews =
    "views" in range.usual
      ? between(range.usual.views[0], range.usual.views[1], `${key}|views`)
      : followers * between(range.usual.perFollower[0], range.usual.perFollower[1], `${key}|views`);
  return {
    handle,
    size,
    followers,
    usualViews: Math.round(usualViews),
    displayName: demo ? `Demo ${demo[2].charAt(0).toUpperCase()}${demo[2].slice(1)}` : `${handle} (demo)`,
    tag: demo ? demo[1] : null,
  };
}

function cast(topic: string): { tag: string; creators: Account[]; audience: Account[]; lookalikes: Account[] } {
  const tag = tagFor(topic);
  const make = (name: string) => accountFor(`demo_${tag}_${name}`);
  return { tag, creators: CREATORS.map((creator) => make(creator.name)), audience: AUDIENCE.map(make), lookalikes: LOOKALIKES.map(make) };
}

function profileFor(account: Account): ProfileCandidate {
  const key = account.handle.toLowerCase();
  return {
    handle: account.handle,
    displayName: account.displayName,
    bio: account.tag ? `Synthetic demo account. Posts about #${account.tag}.` : "Synthetic demo account.",
    followers: account.followers,
    following: Math.round(between(80, 1_500, `${key}|following`)),
    verifiedType: account.size === "large" ? "blue" : "none",
    userId: String(1_000_000_000 + (hash32(`${key}|uid`) % 1_000_000_000)),
  };
}

/* ------------------------------------------------------------------------------------------------
 * Posts
 * ---------------------------------------------------------------------------------------------- */

/** What kind of post this is. The position in this list is stored in the id (four of its low bits). */
const KINDS = ["ordinary", "breakout", "young", "strong", "lookalike", "no_views", "voice", "debate"] as const;
type Kind = (typeof KINDS)[number];

type FakePost = { id: string; time: number; account: Account; kind: Kind; text: string; /** Set when it differs from the language of the request. */ language?: string };

/** Note what a search or a timeline has shown, so that reading a post again returns the same post. */
function remember(posts: readonly FakePost[], language: string): void {
  for (const post of posts) shown.set(post.id, { handle: post.account.handle, text: post.text, language });
  // A Map keeps insertion order: the entries noted longest ago go first.
  for (const id of shown.keys()) {
    if (shown.size <= SHOWN_LIMIT) break;
    shown.delete(id);
  }
}

/** A valid X post id for a publish time: the time in the high bits, the kind and a hash in the low 22. */
function makeId(timeMs: number, kind: Kind, salt: string): string {
  const low = (BigInt(KINDS.indexOf(kind)) << 18n) | BigInt(hash32(salt) & 0x3ffff);
  return String((BigInt(Math.floor(timeMs) - X_EPOCH_MS) << 22n) | low);
}

function kindOf(id: string): Kind {
  const code = Number((BigInt(id) >> 18n) & 0xfn);
  return KINDS[code] ?? "ordinary";
}

/**
 * The numbers of a post follow from its author and its id, so every reading of it agrees.
 * A count the search tool would not have shown is null — never zero.
 */
function numbersFor(account: Account, id: string): Pick<RawPostCandidate, "views" | "likes" | "replies" | "reposts" | "quotes" | "bookmarks" | "postType" | "mediaType"> {
  const kind = kindOf(id);
  const seed = `${account.handle.toLowerCase()}|${id}`;
  const usual = account.usualViews;

  let reach: number;
  switch (kind) {
    case "breakout":
      reach = Math.max(4_000, usual * between(12, 35, `${seed}|reach`));
      break;
    case "young":
      // Already seen by more than twice the author's followers, and still under three times its usual.
      reach = account.followers * between(2.05, 2.3, `${seed}|reach`);
      break;
    case "strong":
      reach = usual * between(1.0, 1.5, `${seed}|reach`);
      break;
    case "voice":
      reach = between(150, 900, `${seed}|reach`);
      break;
    case "debate":
      reach = usual * between(1.2, 2.4, `${seed}|reach`);
      break;
    default:
      reach = usual * between(0.6, 1.6, `${seed}|reach`);
  }

  const rate = kind === "voice" ? between(0.03, 0.08, `${seed}|rate`) : kind === "debate" ? between(0.03, 0.06, `${seed}|rate`) : between(0.015, 0.04, `${seed}|rate`);
  const likes = Math.max(kind === "voice" ? 3 : 1, Math.round(reach * rate * 0.7));
  const replyShare = kind === "debate" ? between(0.5, 1.1, `${seed}|replies`) : kind === "voice" ? between(0.3, 0.9, `${seed}|replies`) : between(0.04, 0.15, `${seed}|replies`);
  const reposts = Math.round(likes * between(0.06, 0.2, `${seed}|reposts`));
  const quotes = Math.round(reposts * (kind === "debate" ? between(0.5, 1, `${seed}|quotes`) : between(0.05, 0.3, `${seed}|quotes`)));

  const typeRoll = unit(`${seed}|type`);
  const mediaRoll = unit(`${seed}|media`);
  let postType = "original";
  if (kind === "voice" && typeRoll < 0.3) postType = "reply";
  else if (kind === "debate" && typeRoll < 0.4) postType = "quote";
  else if (kind !== "voice" && kind !== "debate" && typeRoll < 0.08) postType = "quote";

  return {
    views: kind === "no_views" ? null : Math.round(reach),
    likes,
    replies: Math.round(likes * replyShare),
    reposts,
    // The search tool does not always show these two.
    quotes: unit(`${seed}|quotes-shown`) < 0.15 ? null : quotes,
    bookmarks: unit(`${seed}|bookmarks-shown`) < 0.25 ? null : Math.round(likes * between(0.08, 0.4, `${seed}|bookmarks`)),
    postType,
    mediaType: mediaRoll < 0.55 ? "none" : mediaRoll < 0.75 ? "image" : mediaRoll < 0.85 ? "video" : "link",
  };
}

/**
 * A post as the search tool shows it. The real tool never shows an author's follower count on a
 * post — only a profile lookup does — so here, too, that count is null on every post and is found
 * only in the `profile` of a timeline or profile request.
 */
function candidateFor(post: FakePost, language: string): RawPostCandidate {
  return {
    url: `https://x.com/${post.account.handle}/status/${post.id}`,
    handle: post.account.handle,
    displayName: post.account.displayName,
    text: post.text,
    postedAt: new Date(post.time).toISOString(),
    ...numbersFor(post.account, post.id),
    authorFollowers: null,
    language,
  };
}

const POST_TEXTS = [
  "I reviewed a year of our {topic} work. The same three mistakes kept coming back. Here is the checklist I now run first.",
  "Most advice about {topic} is out of date. This is what actually made a difference for us this year.",
  "A {topic} lesson that took me too long to learn: fix the boring basics before chasing anything new.",
  "Step by step: how we approach {topic} on a brand-new project. Thread.",
  "{Topic} myth: more is always better. Every time we tested it, fewer and better won.",
  "Case study: one small change to how we handle {topic}, and what happened over the next month.",
  "If you are starting with {topic} today, ignore the noise. Three things matter. Everything else can wait.",
  "We ran two approaches to {topic} side by side. The cheaper one did better. Notes below.",
  "The {topic} question I am asked most often, answered in one post.",
  "A quick {topic} tip that almost nobody uses, and why it works.",
  "What I would do differently if I had to learn {topic} again from zero.",
  "Before and after: the same page, the same audience, one change to our {topic} routine.",
] as const;

const VOICE_TEXTS = [
  "Why is {topic} so confusing for beginners? Every guide says something different.",
  "Anyone else struggling with {topic}? I have tried three tools and still cannot tell what is working.",
  "I wish someone would explain {topic} without assuming I have a whole team behind me.",
  "How do I even start with {topic} on a tiny budget? Honest question.",
  "Is it just me, or has {topic} become much harder this year?",
  "Spent the whole weekend on {topic} and I am more lost than when I started. What am I missing?",
  "Does anyone have a simple checklist for {topic}? Everything I find is written for experts.",
  "I keep hearing that {topic} matters. Nobody tells me what to do first.",
] as const;

const DEBATE_TEXTS = [
  "Unpopular opinion: most {topic} advice is a waste of time for a small business.",
  "Hot take: {topic} matters far less than the people selling it will admit.",
  "I disagree with the crowd here. {Topic} is worth the effort, and the sceptics are measuring the wrong thing.",
  "People who say {topic} is dead said the same thing five years ago. They were wrong then too.",
  "The honest answer about {topic}: it depends, and anyone who claims otherwise is selling something.",
  "Counterpoint: {topic} only looks hard because the loudest voices overcomplicate it.",
] as const;

const HISTORY_TEXTS = [
  "Working notes, week {week}: what I tried, what worked, and what I would skip next time.",
  "A small update from the workshop. Nothing dramatic, just steady progress.",
  "Answering a reader question today. The short version is in the replies.",
  "Things I changed my mind about this month.",
  "A reminder to myself as much as anyone: consistency beats intensity.",
  "Behind the scenes of this week's project.",
  "One thing that went wrong this week, and what I am doing about it.",
  "Reading list for the weekend. Three pieces that made me think.",
] as const;

const TAILS = ["", " Details in the replies.", " Save this for later.", " What would you add?", " More on this soon.", " Curious what others see."] as const;

function fill(template: string, topic: string): string {
  const capital = topic.charAt(0).toUpperCase() + topic.slice(1);
  return template.replaceAll("{Topic}", () => capital).replaceAll("{topic}", () => topic);
}

/** Text number `index` of a pool: every combination of sentence and closing line is used before one repeats. */
function variant(pool: readonly string[], index: number, topic: string): string {
  const k = ((index % (pool.length * TAILS.length)) + pool.length * TAILS.length) % (pool.length * TAILS.length);
  return fill(pool[k % pool.length], topic) + TAILS[Math.floor(k / pool.length)];
}

/**
 * A post that shares the subject's words but is about something else — what the relevance judge
 * exists to reject. Built on a look-alike subject from the brief when there is one.
 */
function lookalikeText(topic: string, tag: string, exclude: readonly string[], index: number): string {
  const phrases = exclude.map((entry) => oneLine(entry, 120)).filter((entry) => entry.length >= 4);
  if (phrases.length > 0 && index % 2 === 0) {
    return `Off the usual subject today: ${phrases[Math.floor(index / 2) % phrases.length]}. It has nothing to do with ${topic}, but the hashtag keeps pulling it in. #${tag}`;
  }
  return index % 4 === 1
    ? `GIVEAWAY: follow and repost to win. Tagging #${tag} for reach. This has nothing to do with ${topic} itself.`
    : `We are hiring a designer. Unrelated to ${topic}, but that is where our followers are. #${tag} #jobs`;
}

function historyText(account: Account, dayNumber: number): string {
  const key = account.handle.toLowerCase();
  const template = HISTORY_TEXTS[hash32(`${key}|${dayNumber}|text`) % HISTORY_TEXTS.length];
  const text = template.replaceAll("{week}", () => String((Math.floor(dayNumber / 7) % 52) + 1));
  return account.tag ? `${text} #${account.tag}` : text;
}

/* ------------------------------------------------------------------------------------------------
 * One request: wait a moment, build the answer, write the ledger row
 * ---------------------------------------------------------------------------------------------- */

type Built<T> = { data: T; usage?: UsageSummary; toolCalls?: ToolCallRecord[]; fingerprint?: string | null };

function pause(seed: string, signal: AbortSignal | undefined): Promise<void> {
  const cancelled = () => new ProviderError("aborted", "The request was cancelled.");
  if (signal?.aborted) return Promise.reject(cancelled());
  if (!latencyOn) return Promise.resolve();
  // 50 to 200 ms, fixed per request.
  const ms = 50 + (hash32(`${seed}|delay`) % 151);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(cancelled());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function run<T>(ctx: CallContext, meta: { operation: Operation; seed: string; lens?: string | null }, build: (now: Date) => Built<T>): Promise<OpResult<T>> {
  const started = Date.now();
  let built: Built<T>;
  try {
    await pause(`${meta.operation}|${meta.seed}`, ctx.signal);
    built = build(clock());
  } catch (error) {
    const failure = error instanceof ProviderError ? error : new ProviderError("server", "The demo provider failed unexpectedly.", { cause: error });
    const refused = failure.kind === "invalid_request";
    failure.callId = await recordCall(ctx, {
      operation: meta.operation,
      model: FAKE_MODEL,
      status: refused ? "rejected" : "error",
      errorCode: refused ? "invalid_input" : failure.kind,
      errorMessage: failure.message,
      durationMs: Date.now() - started,
      costUsd: 0,
      costSource: "unknown",
      lens: meta.lens,
    });
    throw failure;
  }
  const durationMs = Date.now() - started;
  const callId = await recordCall(ctx, {
    operation: meta.operation,
    model: FAKE_MODEL,
    status: "ok",
    durationMs,
    usage: built.usage ?? null,
    toolCalls: built.toolCalls ?? null,
    costUsd: 0,
    costSource: "unknown",
    fingerprint: built.fingerprint ?? null,
    lens: meta.lens,
  });
  return { data: built.data, callId, costUsd: 0, costSource: "unknown", model: FAKE_MODEL, durationMs };
}

/** Writers hand their draft through the same reader as the real provider's answers. */
function checked<T>(operation: Operation, output: OutputDef<T>, wire: unknown): Built<T> {
  const read = output.parse(wire);
  if (!read.ok) throw new ProviderError("parse", `${operation}: the demo answer did not match the required structure: ${read.issues.slice(0, 4).join("; ")}`);
  return { data: read.data };
}

function invalid(message: string): ProviderError {
  return new ProviderError("invalid_request", message);
}

/* ------------------------------------------------------------------------------------------------
 * Search-type operations
 * ---------------------------------------------------------------------------------------------- */

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const LANGUAGE = /^[a-z]{2,3}(-[a-z]{2,4})?$/i;

/** 00:00 UTC of a YYYY-MM-DD date, or null when it is not a real date. */
function dayStart(date: string): number | null {
  if (!DATE.test(date)) return null;
  const time = Date.parse(`${date}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === date ? time : null;
}

function handleList(values: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of values) {
    const handle = normalizeHandle(raw);
    if (handle && !out.some((existing) => existing.toLowerCase() === handle.toLowerCase())) out.push(handle);
  }
  return out.slice(0, 20);
}

function searchUsage(searchCalls: number, postsFetched: number, usersFetched: number): UsageSummary {
  return { ...EMPTY_USAGE, searchCalls, postsFetched, usersFetched, serverToolCalls: searchCalls };
}

function outcomeOf(parts: { posts: FakePost[]; language: string; toolCalls: ToolCallRecord[]; usersFetched: number; profile: ProfileCandidate | null; leads?: SearchOutcome["leads"]; notes: string; now: Date }): SearchOutcome {
  const candidates = parts.posts.map((post) => candidateFor(post, post.language ?? parts.language));
  const fetchedSomething = candidates.length > 0 || parts.usersFetched > 0;
  return {
    usable: fetchedSomething,
    unusableReason: fetchedSomething ? null : "nothing_fetched",
    candidates,
    // Every post is listed as a source, the way the real provider annotates what it retrieved.
    citations: candidates.map((candidate) => String(candidate.url)),
    searchCalls: parts.toolCalls.length,
    postsFetched: candidates.length,
    usersFetched: parts.usersFetched,
    toolCalls: parts.toolCalls,
    leads: parts.leads ?? { next_queries: [], related_topics: [], creators: [] },
    notes: parts.notes,
    observedAt: parts.now,
    profile: fetchedSomething ? parts.profile : null,
  };
}

/** Which kinds of post a search returns, in order. Cut to the number of posts asked for. */
const RECIPES: Record<AngleIntent, readonly Kind[]> = {
  top_content: ["breakout", "strong", "ordinary", "breakout", "young", "lookalike", "strong", "breakout", "ordinary", "no_views", "breakout", "ordinary", "strong", "lookalike", "ordinary", "young", "ordinary", "breakout"],
  rising_content: ["young", "ordinary", "young", "breakout", "young", "lookalike", "ordinary", "young", "strong", "no_views", "ordinary", "young", "ordinary", "lookalike", "breakout", "ordinary"],
  lesser_known: ["breakout", "ordinary", "young", "breakout", "ordinary", "lookalike", "breakout", "no_views", "ordinary", "young", "breakout", "ordinary", "lookalike", "ordinary", "breakout", "ordinary"],
  audience_voice: ["voice", "voice", "ordinary", "voice", "lookalike", "voice", "debate", "voice", "no_views", "voice", "ordinary", "voice", "lookalike", "voice", "young", "voice"],
  debate: ["debate", "debate", "voice", "debate", "strong", "lookalike", "debate", "ordinary", "debate", "no_views", "voice", "debate", "lookalike", "ordinary", "debate", "young"],
  creators: ["breakout", "ordinary", "strong", "breakout", "ordinary", "ordinary", "breakout", "strong", "lookalike", "ordinary", "breakout", "no_views", "ordinary", "young", "ordinary", "lookalike"],
  adjacent: ["ordinary", "breakout", "ordinary", "young", "strong", "lookalike", "ordinary", "breakout", "no_views", "ordinary", "young", "ordinary", "lookalike", "strong", "ordinary", "breakout"],
  specific: ["ordinary", "breakout", "ordinary", "ordinary", "young", "ordinary", "no_views", "ordinary", "breakout", "ordinary", "ordinary", "ordinary"],
};

/** Hours before the end of the window at which young posts were published. */
const YOUNG_HOURS = [8, 20, 32, 44] as const;

function buildSearch(input: SearchPostsInput, now: Date): Built<SearchOutcome> {
  const start = dayStart(input.fromDate);
  const lastDay = dayStart(input.toDate);
  if (start === null || lastDay === null || start > lastDay) throw invalid("The search window is not a valid pair of dates (YYYY-MM-DD, from before to).");
  const end = lastDay + DAY_MS;

  const topic = oneLine(input.brief.topic.name, 80) || "the subject";
  const allow = handleList(input.angle.allow_handles);
  const exclude = allow.length > 0 ? [] : handleList(input.angle.exclude_handles);
  const language = LANGUAGE.test(input.brief.language) ? input.brief.language.toLowerCase() : "";
  // The same identity the real provider records: the same search always returns the same posts.
  const print = searchFingerprint({
    topic: input.brief.topic.name,
    intent: input.angle.intent,
    queries: input.angle.queries,
    fromDate: input.fromDate,
    toDate: input.toDate,
    allowHandles: allow,
    excludeHandles: exclude,
    language,
  });

  const { tag, creators, audience, lookalikes } = cast(topic);
  const blocked = new Set(exclude.map((handle) => handle.toLowerCase()));
  const open = (accounts: readonly Account[]) => accounts.filter((account) => !blocked.has(account.handle.toLowerCase()));
  const named = allow.map(accountFor);
  const ofSize = (...sizes: Size[]) => open(creators).filter((account) => sizes.includes(account.size));

  // Who writes which kind of post. A search limited to named accounts returns only their posts.
  const pools: Record<Kind, Account[]> =
    named.length > 0
      ? { ordinary: named, breakout: named, young: named, strong: named, lookalike: [], no_views: named, voice: named, debate: named }
      : {
          ordinary: open(creators),
          breakout: input.angle.intent === "lesser_known" ? ofSize("small") : ofSize("medium", "small"),
          young: ofSize("small"),
          strong: ofSize("large"),
          lookalike: open(lookalikes),
          no_views: open(creators),
          voice: [...open(audience), ...ofSize("small")],
          debate: ofSize("medium", "large"),
        };

  const recipe = named.length > 0 ? RECIPES.specific : RECIPES[input.angle.intent];
  const maxPosts = clampInt(input.maxPosts, 1, 100);
  const latest = now.getTime() - PUBLISH_MARGIN_MS;
  // Settled posts sit in the older part of the window when it is long enough to have one.
  const settledEnd = end - start > 4 * DAY_MS ? end - 50 * HOUR_MS : end;
  const textBase = hash32(`${print}|text`);

  const posts: FakePost[] = [];
  const seen = new Set<string>();
  const turns: Partial<Record<Kind, number>> = {};
  for (let slot = 0; slot < maxPosts; slot++) {
    const kind = recipe[slot % recipe.length];
    const pool = pools[kind];
    if (pool.length === 0) continue;
    const turn = turns[kind] ?? 0;
    turns[kind] = turn + 1;
    const account = pool[(hash32(`${print}|${kind}`) + turn) % pool.length];

    let time = Math.floor(start + unit(`${print}|${slot}|time`) * (settledEnd - start));
    if (kind === "young") {
      const hours = YOUNG_HOURS[turn % YOUNG_HOURS.length] + between(-3, 2, `${print}|${slot}|young`);
      const recent = Math.floor(end - hours * HOUR_MS);
      if (recent >= start) time = recent;
    }
    // Not published yet when the search ran, or older than post ids go.
    if (time >= latest || time <= X_EPOCH_MS + 60_000) continue;

    const id = makeId(time, kind, `${print}|${slot}`);
    if (seen.has(id)) continue;
    seen.add(id);

    let text: string;
    if (kind === "lookalike") text = lookalikeText(topic, tag, input.brief.relevance.exclude, turn);
    else if (kind === "voice") text = variant(VOICE_TEXTS, textBase + turn, topic);
    else if (kind === "debate") text = variant(DEBATE_TEXTS, textBase + turn, topic);
    else text = variant(POST_TEXTS, textBase + slot, topic);
    posts.push({ id, time, account, kind, text });
  }

  const queries = input.angle.queries.map((query) => oneLine(query, 200)).filter(Boolean);
  const toolCalls: ToolCallRecord[] = (queries.length > 0 ? queries.slice(0, 3) : [`"${topic}" -is:retweet`]).map((query) => ({
    name: "x_keyword_search",
    arguments: JSON.stringify({ query }),
  }));
  toolCalls.push({ name: "x_semantic_search", arguments: JSON.stringify({ query: topic }) });

  const strongAuthors: string[] = [];
  for (const post of posts) {
    if (post.kind === "breakout" && !strongAuthors.includes(post.account.handle)) strongAuthors.push(post.account.handle);
  }
  const include = input.brief.relevance.include.map((entry) => oneLine(entry, 80)).filter(Boolean);
  remember(posts, language || "en");
  const outcome = outcomeOf({
    posts,
    language: language || "en",
    toolCalls,
    usersFetched: 0,
    profile: null,
    leads: {
      next_queries: [`"${topic}" mistakes -is:retweet`, `"${topic}" case study min_faves:50`, `${topic} for beginners`],
      related_topics: include.length > 0 ? include.slice(0, 3) : [`${topic} tools`, `${topic} case studies`],
      creators: strongAuthors.slice(0, 5),
    },
    notes:
      posts.length > 0
        ? `Demo provider: ran ${toolCalls.length} searches and returned ${posts.length} generated posts dated ${input.fromDate} to ${input.toDate}.`
        : `Demo provider: no posts fall inside ${input.fromDate} to ${input.toDate}.`,
    now,
  });
  return { data: outcome, usage: searchUsage(toolCalls.length, posts.length, 0), toolCalls, fingerprint: print };
}

function buildTimeline(input: FetchTimelineInput, now: Date): Built<SearchOutcome> {
  const handle = normalizeHandle(input.handle);
  if (!handle) throw invalid("The account handle is not valid.");
  const account = accountFor(handle);
  const key = handle.toLowerCase();
  const today = dayStart(input.today) ?? Math.floor(now.getTime() / DAY_MS) * DAY_MS;
  const sinceDays = clampInt(input.sinceDays, 1, 365);
  // Between 12 and 20 posts, fixed per account.
  const wanted = Math.min(clampInt(input.maxPosts, 1, 100), 12 + (hash32(`${key}|history`) % 9));
  const latest = now.getTime() - PUBLISH_MARGIN_MS;

  // The account's history is tied to calendar days, not to the day of the request: asking again
  // tomorrow returns the same posts, shifted by one day. Every post is at least a day old.
  const posts: FakePost[] = [];
  for (let back = 2; back <= sinceDays && posts.length < wanted; back++) {
    const day = today - back * DAY_MS;
    const dayNumber = Math.round(day / DAY_MS);
    if (unit(`${key}|${dayNumber}|posted`) >= 0.8) continue;
    const time = day + Math.floor(unit(`${key}|${dayNumber}|time`) * DAY_MS);
    if (time >= latest || time <= X_EPOCH_MS + 60_000) continue;
    posts.push({ id: makeId(time, "ordinary", `${key}|${dayNumber}`), time, account, kind: "ordinary", text: historyText(account, dayNumber) });
  }

  const toolCalls: ToolCallRecord[] = [
    { name: "x_keyword_search", arguments: JSON.stringify({ query: `from:${handle} -is:retweet -is:reply` }) },
    { name: "x_user_search", arguments: JSON.stringify({ query: handle }) },
  ];
  remember(posts, "en");
  const outcome = outcomeOf({
    posts,
    language: "en",
    toolCalls,
    usersFetched: 1,
    profile: profileFor(account),
    notes: `Demo provider: returned the ${posts.length} most recent generated posts of @${handle}.`,
    now,
  });
  return {
    data: outcome,
    usage: searchUsage(toolCalls.length, posts.length, 1),
    toolCalls,
    fingerprint: fingerprint("baseline", { handle: key, from: new Date(today - sinceDays * DAY_MS).toISOString().slice(0, 10), to: new Date(today).toISOString().slice(0, 10), max: clampInt(input.maxPosts, 1, 100) }),
  };
}

function buildPosts(input: FetchPostsInput, now: Date): Built<SearchOutcome> {
  const latest = now.getTime() - PUBLISH_MARGIN_MS;
  const posts: FakePost[] = [];
  const seen = new Set<string>();
  for (const wanted of input.posts) {
    if (!isValidPostId(wanted.id) || seen.has(wanted.id)) continue;
    const published = postIdToDate(wanted.id);
    if (!published || published.getTime() >= latest) continue;
    seen.add(wanted.id);
    const before = shown.get(wanted.id);
    if (before) {
      // Shown earlier: it comes back as the same post — its real author and its real text — whoever
      // the request says wrote it. A reader that confirms a post by reading it again can rely on that.
      posts.push({ id: wanted.id, time: published.getTime(), account: accountFor(before.handle), kind: kindOf(wanted.id), text: before.text, language: before.language });
      continue;
    }
    // Never shown by this process (after a restart, say): all that is known is what the request
    // says. The post is reported under the author named there — or a synthetic one when none is —
    // with a short stand-in text; its numbers still follow from its author and id as always.
    const handle = normalizeHandle(wanted.handle) ?? parsePostUrl(wanted.url)?.handle ?? `demo_acct_${AUDIENCE[hash32(`${wanted.id}|author`) % AUDIENCE.length]}`;
    posts.push({ id: wanted.id, time: published.getTime(), account: accountFor(handle), kind: kindOf(wanted.id), text: `Demo post by @${handle}, read again.` });
  }
  const toolCalls: ToolCallRecord[] = posts.map((post) => ({ name: "x_thread_fetch", arguments: JSON.stringify({ post_id: post.id }) }));
  const outcome = outcomeOf({
    posts,
    language: "en",
    toolCalls,
    usersFetched: 0,
    profile: null,
    notes: `Demo provider: read ${posts.length} of ${input.posts.length} requested posts again.`,
    now,
  });
  return { data: outcome, usage: searchUsage(toolCalls.length, posts.length, 0), toolCalls, fingerprint: fingerprint("refresh", { ids: [...seen].sort() }) };
}

/* ------------------------------------------------------------------------------------------------
 * Judgement
 * ---------------------------------------------------------------------------------------------- */

/** Wording that marks a post as only looking related. The generated look-alikes always carry one. */
const OFF_TOPIC_MARKERS = ["nothing to do with", "unrelated to", "giveaway"] as const;

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function hasWord(text: string, word: string): boolean {
  let from = 0;
  for (;;) {
    const at = text.indexOf(word, from);
    if (at === -1) return false;
    const before = at === 0 ? "" : text[at - 1];
    const after = text[at + word.length] ?? "";
    if (!/[a-z0-9]/.test(before) && !/[a-z0-9]/.test(after)) return true;
    from = at + 1;
  }
}

/**
 * The keyword rule that stands in for the relevance judge: a post carrying an off-topic marker or a
 * look-alike subject from the definition scores low, a post that names the subject scores high,
 * and anything else is treated as unrelated.
 */
function judgeWire(input: JudgeRelevanceInput, post: { alias: string; text: string }): { alias: string; relevance: number; reason: string; off_topic_kind: string | null } {
  const text = post.text.toLowerCase();
  const seed = `${input.topic.name}|${post.text}`;
  const lookalike = input.relevance.exclude.map((entry) => entry.trim().toLowerCase()).find((entry) => entry.length >= 4 && text.includes(entry));
  if (lookalike !== undefined) {
    return { alias: post.alias, relevance: round2(between(0.05, 0.2, seed)), reason: `About a look-alike subject: ${oneLine(lookalike, 80)}`, off_topic_kind: "different meaning of the word" };
  }
  if (OFF_TOPIC_MARKERS.some((marker) => text.includes(marker))) {
    return { alias: post.alias, relevance: round2(between(0.05, 0.2, seed)), reason: "Only mentions the subject; it is about something else", off_topic_kind: "promotion" };
  }

  const name = input.topic.name.trim().toLowerCase();
  const words = subjectWords(input.topic.name);
  const tags = text.match(/#[a-z0-9_]+/g)?.map((entry) => entry.slice(1)) ?? [];
  const named =
    (name !== "" && text.includes(name)) ||
    words.some((word) => hasWord(text, word)) ||
    // Accounts tag their posts with a shortened subject word ("#delive" for deliverability).
    tags.some((entry) => entry.length >= 3 && words.some((word) => word.startsWith(entry)));
  if (named) return { alias: post.alias, relevance: round2(between(0.8, 0.95, seed)), reason: `About ${oneLine(input.topic.name, 80)}`, off_topic_kind: null };

  const partial = input.relevance.include.map((entry) => entry.trim().toLowerCase()).some((entry) => entry.length >= 4 && text.includes(entry));
  if (partial) return { alias: post.alias, relevance: round2(between(0.65, 0.8, seed)), reason: "About a listed sub-topic", off_topic_kind: null };
  return { alias: post.alias, relevance: round2(between(0.15, 0.35, seed)), reason: "No clear link to the subject", off_topic_kind: "unrelated" };
}

function analysisWire(post: AnalysePostsInput["posts"][number]): Record<string, unknown> {
  const text = post.text.trim();
  const lower = text.toLowerCase();
  const opening = oneLine(text.split(/(?<=[.!?:])\s/)[0] ?? text, 200);
  const question = opening.endsWith("?");
  const contrarian = /unpopular opinion|hot take|disagree|counterpoint|myth/.test(lower);
  const promotional = /giveaway|hiring|discount|promo code|buy now/.test(lower);
  const complaint = /struggling|confusing|lost|harder|nobody tells/.test(lower);
  const wish = /\bi wish\b/.test(lower);

  let hookType = "bold claim";
  if (question) hookType = "question";
  else if (contrarian) hookType = "contrarian";
  else if (/^step by step|^how /.test(lower)) hookType = "how-to";
  else if (/^case study|^before and after/.test(lower)) hookType = "story";

  let signal: "complaint" | "question" | "desire" | "objection" | "none" = "none";
  if (wish) signal = "desire";
  else if (complaint) signal = "complaint";
  else if (question) signal = "question";

  return {
    alias: post.alias,
    summary: opening === "" ? null : `The post says: ${oneLine(opening, 240)}`,
    hook: opening === "" ? null : opening,
    hook_type: hookType,
    format: post.media_type === "image" || post.media_type === "video" || post.media_type === "link" || post.media_type === "poll" ? post.media_type : lower.includes("thread") ? "thread" : "single post",
    angle: contrarian ? "pushes against the common view" : question ? "asks the audience" : "shares a practical lesson",
    emotion: complaint ? "frustration" : contrarian ? "defiance" : "curiosity",
    narrative: contrarian ? "claim first, then the reasoning" : "lesson first, then the example",
    content_type: promotional ? "promotion" : question ? "question" : contrarian ? "opinion" : "tutorial",
    audience_signal: signal,
    controversy: round2(contrarian ? between(0.55, 0.85, lower) : between(0.05, 0.3, lower)),
    is_promotional: promotional,
  };
}

/* ------------------------------------------------------------------------------------------------
 * Planning
 * ---------------------------------------------------------------------------------------------- */

const MODE_ANGLES: Record<ResearchMode, readonly AngleIntent[]> = {
  discover_content: ["top_content", "lesser_known", "rising_content", "audience_voice", "creators", "adjacent", "debate"],
  trend_scan: ["rising_content", "top_content", "adjacent", "lesser_known", "debate", "audience_voice", "creators"],
  audience_voice: ["audience_voice", "debate", "adjacent", "top_content", "rising_content", "lesser_known", "creators"],
  creator_scan: ["creators", "top_content", "lesser_known", "rising_content", "adjacent", "audience_voice", "debate"],
  post_investigation: ["top_content", "creators", "audience_voice", "rising_content", "lesser_known", "adjacent", "debate"],
  general: ["top_content", "audience_voice", "rising_content", "lesser_known", "debate", "creators", "adjacent"],
};

const MODE_WANTS: Record<ResearchMode, readonly Want[]> = {
  discover_content: ["examples", "patterns", "opportunities"],
  trend_scan: ["trends", "examples", "opportunities"],
  audience_voice: ["audience", "debates", "opportunities"],
  creator_scan: ["creators", "examples", "patterns"],
  post_investigation: ["examples", "patterns"],
  general: ["examples", "patterns", "audience", "opportunities"],
};

const ANGLE_TEXT: Record<AngleIntent, { purpose: (s: string) => string; instructions: (s: string) => string; queries: (s: string) => string[] }> = {
  top_content: {
    purpose: (s) => `${s} posts that performed strongly`,
    instructions: (s) => `Find the posts about ${s} with the strongest engagement in the window. Leave out promotions and giveaways.`,
    queries: (s) => [`"${s}" min_faves:200 -is:retweet`, `${s} tips min_faves:100 -is:retweet`],
  },
  rising_content: {
    purpose: (s) => `Recent ${s} posts gaining early traction`,
    instructions: (s) => `Look at the last two days for posts about ${s} whose numbers are growing fast for their age.`,
    queries: (s) => [`"${s}" min_faves:20 -is:retweet`, `${s} today -is:retweet`],
  },
  lesser_known: {
    purpose: (s) => `Strong ${s} posts from smaller accounts`,
    instructions: (s) => `Find posts about ${s} that did well for the size of the account. Skip famous accounts.`,
    queries: (s) => [`"${s}" min_faves:50 -is:retweet`, `${s} lesson learned -is:retweet`],
  },
  audience_voice: {
    purpose: (s) => `What people ask and struggle with about ${s}`,
    instructions: (s) => `Find questions, complaints and wishes about ${s} in ordinary people's own words. Low engagement is fine.`,
    queries: (s) => [`"${s}" "how do I"`, `"${s}" struggling OR confused`, `"${s}" "I wish"`],
  },
  debate: {
    purpose: (s) => `Where opinions about ${s} divide`,
    instructions: (s) => `Find posts that take a clear position on ${s}, and the replies and quote posts that push back.`,
    queries: (s) => [`"${s}" "unpopular opinion"`, `"${s}" overrated OR dead`],
  },
  creators: {
    purpose: (s) => `Who is consistently good on ${s}`,
    instructions: (s) => `Find accounts with several strong posts about ${s}, not one lucky hit, and return their best recent posts.`,
    queries: (s) => [`"${s}" thread min_faves:100 -is:retweet`, `${s} guide min_faves:100 -is:retweet`],
  },
  adjacent: {
    purpose: (s) => `Neighbouring vocabulary around ${s}`,
    instructions: (s) => `Try the sub-topics, tools and everyday wording people use around ${s} that the obvious queries miss.`,
    queries: (s) => [`${s} tools -is:retweet`, `${s} checklist -is:retweet`, `${s} beginners -is:retweet`],
  },
  specific: {
    purpose: (s) => `The accounts and posts named for ${s}`,
    instructions: (s) => `Return the posts of the named accounts about ${s} inside the window, and fetch any named post with its thread.`,
    queries: (s) => [`"${s}" -is:retweet`],
  },
};

function angleWire(intent: AngleIntent, subject: string, extra: { key?: string; allow?: string[]; exclude?: string[]; queries?: string[] } = {}): Record<string, unknown> {
  const words = ANGLE_TEXT[intent];
  return {
    key: extra.key ?? intent.replace(/_/g, "-"),
    purpose: oneLine(words.purpose(subject), 160),
    intent,
    instructions: words.instructions(subject),
    queries: extra.queries ?? words.queries(subject),
    from_date: null,
    to_date: null,
    allow_handles: extra.allow ?? [],
    exclude_handles: extra.exclude ?? [],
  };
}

function modeFor(input: PlanResearchInput): ResearchMode {
  if (input.postUrl) return "post_investigation";
  if (input.mission) return "general";
  const text = input.question.toLowerCase();
  if (/\b(trend|trends|trending|emerging|rising|taking off|gaining)\b/.test(text)) return "trend_scan";
  if (/\b(saying|asking|complain|complaining|struggl\w*|questions?|pain points?|frustrat\w*|audience)\b/.test(text)) return "audience_voice";
  if (/\b(who|creators?|accounts?|follow|influencers?)\b/.test(text)) return "creator_scan";
  if (/\b(working|works|best|top|perform\w*|viral|examples?|successful)\b/.test(text)) return "discover_content";
  return "general";
}

function windowFor(question: string, fallback: number): number {
  const text = question.toLowerCase();
  if (/\b(today|24 hours)\b/.test(text)) return 2;
  if (/\bthis week\b|\blast week\b|\bpast week\b|\b7 days\b/.test(text)) return 7;
  if (/\bthis month\b|\blast month\b|\bpast month\b|\b30 days\b/.test(text)) return 30;
  if (/\bthis year\b|\blast year\b|\bpast year\b/.test(text)) return 365;
  return clampInt(fallback, 1, 365);
}

function topicWords(subject: string): { description: string; scope: string; include: string[]; exclude: string[] } {
  return {
    description: `Posts about ${subject}: advice, examples, results and opinions.`,
    scope: `The post is about ${subject} itself: how to do it, what works, results, questions or opinions.`,
    include: [`${subject} tips`, `${subject} examples`, `${subject} mistakes`],
    exclude: [`giveaways and promotions that only mention ${subject}`, `job adverts that only mention ${subject}`],
  };
}

function planWire(input: PlanResearchInput): unknown {
  const { mission, previous } = input;
  const mode = modeFor(input);
  const subject = mission ? oneLine(mission.topic.name, 80) : previous ? previous.brief.topic.name : subjectFrom(input.question);
  const generic = topicWords(subject);
  const windowDays = windowFor(input.question, input.defaultWindowDays);
  const named = mission ? [] : handleList(input.question.match(/@[A-Za-z0-9_]{1,15}\b/g) ?? []);
  const postHandle = input.postUrl ? (parsePostUrl(input.postUrl)?.handle ?? null) : null;

  const angles: Record<string, unknown>[] = [];
  if (!mission && input.postUrl) {
    angles.push(angleWire("specific", subject, { key: "the-post", allow: postHandle ? [postHandle] : [], queries: [input.postUrl] }));
  } else if (named.length > 0) {
    angles.push(angleWire("specific", subject, { key: "named-accounts", allow: named }));
  }
  const intents = mission ? [...new Set(mission.intents)] : MODE_ANGLES[mode];
  for (const intent of intents) {
    if (angles.some((angle) => angle.intent === intent)) continue;
    const known = mission ? mission.knownQueries.map((query) => oneLine(query, 200)).filter(Boolean) : [];
    angles.push(angleWire(intent, subject, intent === "top_content" && known.length > 0 ? { queries: known.slice(0, 3) } : {}));
  }

  const objective = mission ? `Keep track of what is working, emerging and being discussed about ${subject} on X.` : oneLine(input.question, 380) || `Find out what is working in ${subject} on X.`;
  return {
    brief: {
      objective,
      mode,
      topic: previous && !mission ? previous.brief.topic : { name: subject, description: generic.description },
      relevance: previous && !mission ? previous.brief.relevance : { scope: generic.scope, include: generic.include, exclude: generic.exclude },
      audience: previous?.brief.audience ?? null,
      window_days: windowDays,
      language: previous?.brief.language ?? "en",
      wants: MODE_WANTS[mode],
      handles: named,
      post_urls: input.postUrl ? [input.postUrl] : [],
      assumptions: [`Looked at posts from the last ${windowDays} days.`, "Looked at posts written in English.", "Demo mode: the posts are generated samples, not live posts from X."],
    },
    angles: angles.slice(0, clampInt(input.maxAngles, 1, 12)),
  };
}

function refinementWire(input: PlanRefinementInput): unknown {
  const subject = input.brief.topic.name;
  const rounds = input.memory.reduce((latest, angle) => Math.max(latest, angle.round), 0);
  if (input.roundsLeft <= 0 || rounds >= 2) {
    return {
      diagnosis: "The searches so far covered the obvious angles, and new ones would mostly repeat them. The research stops here.",
      angles: [],
      stop: true,
      stop_reason: "Further searching is unlikely to add stronger examples.",
    };
  }
  const used = new Set(input.memory.map((angle) => angle.intent));
  const dominant = handleList(input.memory.flatMap((angle) => angle.dominantHandles)).slice(0, 5);
  const fresh = MODE_ANGLES.general.filter((intent) => !used.has(intent));
  const intents = fresh.length > 0 ? fresh : (["adjacent", "lesser_known"] as const);
  const angles = intents.slice(0, clampInt(input.maxAngles, 1, 12)).map((intent) =>
    angleWire(intent, subject, {
      key: `${intent.replace(/_/g, "-")}-r${rounds + 1}`,
      exclude: dominant,
      // New wording, so the same search is never run twice.
      queries: ANGLE_TEXT[intent].queries(subject).map((query) => `${query} -filter:links`),
    }),
  );
  const gap = input.gaps.length > 0 ? oneLine(input.gaps[0], 300) : "The first searches did not find enough strong examples.";
  return { diagnosis: `${gap} The next searches try different angles and look past the accounts that dominated so far.`, angles, stop: false, stop_reason: null };
}

/* ------------------------------------------------------------------------------------------------
 * Writing
 * ---------------------------------------------------------------------------------------------- */

function uniqueAliases<T extends { alias: string }>(items: readonly T[]): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const alias = item.alias.trim();
    if (alias === "" || seen.has(alias)) return false;
    seen.add(alias);
    return true;
  });
}

/** One post per creator, in the order given. */
function oneEach(items: readonly EvidenceItem[], max: number): EvidenceItem[] {
  const handles = new Set<string>();
  const out: EvidenceItem[] = [];
  for (const item of items) {
    const key = item.handle.toLowerCase();
    if (handles.has(key)) continue;
    handles.add(key);
    out.push(item);
    if (out.length >= max) break;
  }
  return out;
}

function cite(items: readonly EvidenceItem[], max: number): string[] {
  return items.slice(0, max).map((item) => item.alias);
}

function byCreator(items: readonly EvidenceItem[], max: number): { handle: string; items: EvidenceItem[] }[] {
  const groups: { handle: string; items: EvidenceItem[] }[] = [];
  for (const item of items) {
    const group = groups.find((entry) => entry.handle.toLowerCase() === item.handle.toLowerCase());
    if (group) group.items.push(item);
    else groups.push({ handle: item.handle, items: [item] });
  }
  return groups.slice(0, max);
}

const DEBATE_WORDS = /opinion|hot take|disagree|counterpoint|is dead|overrated/i;

function opportunityWires(subject: string, audience: string | null, support: readonly EvidenceItem[], max: number): Record<string, unknown>[] {
  if (support.length === 0) return [];
  const first = cite(oneEach(support, 3), 3);
  const second = cite([...support].reverse(), 2);
  return [
    {
      title: oneLine(`A plain walkthrough of one ${subject} fix`, 140),
      topic: subject,
      hook: `I changed one thing in how we handle ${subject}. Here is what happened next.`,
      format: "A short thread, one step per post",
      audience: audience ?? `People who are new to ${subject}`,
      why: `Specific, lesson-first posts are the strongest examples in this evidence ${refsText(first)}.`,
      original_angle: "Use your own case and your own results. Show the before and the after instead of repeating general advice.",
      evidence: first,
    },
    {
      title: oneLine(`The beginner question about ${subject}, answered properly`, 140),
      topic: subject,
      hook: `The question about ${subject} that everyone asks and nobody answers in plain words.`,
      format: "One post with a simple checklist image",
      audience: audience ?? `People who feel lost with ${subject}`,
      why: `The evidence shows interest in clear starting points ${refsText(second)}.`,
      original_angle: "Answer from what you have seen with your own customers, in the words they use.",
      evidence: second,
    },
  ].slice(0, max);
}

function reportWire(input: WriteReportInput, evidence: readonly EvidenceItem[]): unknown {
  const subject = input.brief.topic.name;
  const proof = input.brief.mode === "audience_voice" ? [...evidence] : evidence.filter((item) => item.role !== "discussion");
  const examples = proof.filter((item) => item.role === "example");
  const emerging = proof.filter((item) => item.role === "emerging");
  const discussions = evidence.filter((item) => item.role === "discussion");
  const voices = discussions.length > 0 ? discussions : [...evidence];
  const spread = oneEach(proof, 4);
  const lead = cite(spread, 3);

  const findings: Record<string, unknown>[] = [];
  if (proof.length > 0) {
    findings.push({
      title: oneLine(`What the strongest ${subject} posts have in common`, 140),
      detail: `The posts that travelled furthest teach one specific, practical thing and say so in the first line ${refsText(lead)}. Broad commentary is rarer among them.`,
      evidence: lead,
    });
  }
  if (oneEach(examples, 3).length >= 2) {
    const refs = cite(oneEach(examples, 3), 3);
    findings.push({ title: "Proven examples come from more than one account", detail: `The strong results here are not the work of a single creator ${refsText(refs)}.`, evidence: refs });
  }
  if (emerging.length > 0) {
    const refs = cite(emerging, 3);
    findings.push({ title: "Some recent posts are gaining early", detail: `A few young posts are moving quickly ${refsText(refs)}. That is an early signal, not proof.`, evidence: refs });
  }

  const patterns: Record<string, unknown>[] = [];
  if (spread.length >= 2) {
    const refs = cite(spread, 4);
    patterns.push({
      name: "The takeaway comes first",
      kind: "hook",
      observed: `These posts open with the result or the lesson before any detail ${refsText(refs)}.`,
      interpretation: "Leading with the takeaway may work because a reader can tell at once whether the post is for them.",
      evidence: refs,
    });
  }

  const trends: Record<string, unknown>[] = [];
  if (oneEach(emerging, 4).length >= 2) {
    const refs = cite(oneEach(emerging, 4), 4);
    trends.push({
      name: oneLine(`Hands-on ${subject} walkthroughs`, 120),
      description: `Recent posts by different accounts walk through one real example ${refsText(refs)}. Interest may be growing; these are early signals.`,
      evidence: refs,
    });
  }

  const audience: Record<string, unknown>[] = [];
  if (voices.length > 0) {
    const questions = voices.filter((item) => item.text.includes("?"));
    const refs = cite(questions.length > 0 ? questions : voices, 3);
    audience.push({ insight: `People ask where to start with ${subject} and say the advice they find contradicts itself ${refsText(refs)}.`, kind: "question", evidence: refs });
  }

  const debates: Record<string, unknown>[] = [];
  const contested = evidence.filter((item) => DEBATE_WORDS.test(item.text));
  if (contested.length > 0) {
    debates.push({
      topic: oneLine(`Whether ${subject} is worth the effort for a small team`, 160),
      positions: ["It pays off once the basics are done well.", "Most of it is wasted effort for a small business."],
      evidence: cite(contested, 4),
    });
  }

  const creators = byCreator(proof, 3).map((group) => ({
    handle: group.handle,
    why: `Its posts on ${subject} are among the strongest examples here ${refsText(cite(group.items, 2))}.`,
    evidence: cite(group.items, 3),
  }));

  const answer =
    evidence.length === 0
      ? `The research found no usable posts on ${subject} in this window, so there is nothing to report yet.`
      : proof.length > 0
        ? `The posts that work best on ${subject} are specific and practical, and they lead with the lesson ${refsText(lead)}.\n\nThe opportunities below build on that. Each one is an angle to make your own, not a post to copy.`
        : `The posts found on ${subject} show what people are saying, but none of them is a proven example of what performs ${refsText(cite(voices, 2))}.`;

  return {
    key_findings: findings,
    patterns,
    trends,
    audience,
    debates,
    opportunities: opportunityWires(subject, input.brief.audience, proof, 2),
    creators,
    limitations: [...input.caveats.slice(0, 4).map((caveat) => oneLine(caveat, 280)), "Demo mode: this report was written by the built-in test provider from generated sample posts, not from live posts on X."],
    followups: [`Which openings work best for ${subject}?`, `Which smaller accounts are worth following for ${subject}?`, `What are people asking about ${subject}?`].map((entry) => oneLine(entry, 200)),
    answer,
    headline: oneLine(evidence.length === 0 ? `No usable posts on ${subject} in this window` : `What is working in ${subject} right now`, 160),
  };
}

function lensWire(input: AnalyseLensInput, evidence: readonly EvidenceItem[], max: number): unknown {
  const subject = oneLine(input.topic.name, 80) || "this subject";
  const proof = evidence.filter((item) => item.role !== "discussion");
  const examples = evidence.filter((item) => item.role === "example");
  const discussions = evidence.filter((item) => item.role === "discussion");

  switch (input.lens) {
    case "standouts":
      return {
        items: examples.slice(0, max).map((item) => ({
          alias: item.alias,
          title: oneLine(`${CLASSIFICATION_LABEL[item.classification]} on ${subject} from @${item.handle}`, 140),
          takeaway: "It leads with the lesson and backs it with one concrete example. That structure is worth borrowing.",
        })),
      };
    case "momentum": {
      const spread = oneEach(proof, 8);
      if (spread.length === 0) return { themes: [] };
      return {
        themes: [
          {
            name: oneLine(`Hands-on ${subject} walkthroughs`, 120),
            description: `Recent posts walk through one real example instead of giving general advice ${refsText(cite(spread, 3))}. The signal rests on the posts listed.`,
            evidence: cite(spread, 8),
          },
        ].slice(0, max),
      };
    }
    case "voices": {
      const pool = discussions.length > 0 ? discussions : [...evidence];
      if (pool.length === 0) return { insights: [] };
      const questions = pool.filter((item) => item.text.includes("?"));
      const rest = pool.filter((item) => !item.text.includes("?"));
      const insights: Record<string, unknown>[] = [
        {
          title: oneLine(`Where to start with ${subject}`, 140),
          insight: `People ask for a simple first step and say the guides they find assume too much ${refsText(cite(questions.length > 0 ? questions : pool, 2))}.`,
          kind: "question",
          evidence: cite(questions.length > 0 ? questions : pool, 8),
        },
      ];
      if (rest.length > 0 && questions.length > 0) {
        insights.push({
          title: "Advice that contradicts itself",
          insight: `People describe trying several approaches without being able to tell which one works ${refsText(cite(rest, 2))}.`,
          kind: "frustration",
          evidence: cite(rest, 8),
        });
      }
      return { insights: insights.slice(0, max) };
    }
    case "debates": {
      const contested = evidence.filter((item) => DEBATE_WORDS.test(item.text));
      if (contested.length === 0) return { debates: [] };
      return {
        debates: [
          {
            topic: oneLine(`Whether ${subject} is worth the effort for a small team`, 160),
            positions: ["It pays off once the basics are done well.", "Most of it is wasted effort for a small business."],
            evidence: cite(contested, 8),
          },
        ].slice(0, max),
      };
    }
    case "creators":
      return {
        creators: byCreator(proof, max).map((group) => ({
          handle: group.handle,
          why: `Its posts on ${subject} in this evidence are specific and practical ${refsText(cite(group.items, 2))}.`,
          evidence: cite(group.items, 8),
        })),
      };
    case "patterns": {
      const spread = oneEach(proof, 6);
      if (spread.length < 2) return { patterns: [] };
      return {
        patterns: [
          {
            name: "The takeaway comes first",
            kind: "hook",
            observed: `These posts open with the result or the lesson before any detail ${refsText(cite(spread, 3))}.`,
            interpretation: "Leading with the takeaway may work because a reader can tell at once whether the post is for them.",
            evidence: cite(spread, 6),
          },
        ].slice(0, max),
      };
    }
    case "opportunities":
      return { opportunities: opportunityWires(subject, null, evidence, Math.min(max, 2)) };
  }
}

const CONTENT_VERBS = /\b(write|draft|compose|rewrite)\b/;
const CONTENT_ASKS = /\b(create|generate|make|give me|turn (this|these|it|that) into)\b.*\b(threads?|hooks?|angles?|scripts?|videos?|images?|calendar|drafts?|captions?|ideas)\b/;

/** "Threads" after "on", "for", "to" or "in" is the platform; a thread anywhere else is the format. */
const THREADS_THE_PLATFORM = /\b(?:on|for|to|in)\s+threads\b/g;

function draftKind(lowered: string): DraftKind {
  const text = lowered.replace(THREADS_THE_PLATFORM, " ");
  if (/\bthreads?\b/.test(text)) return "thread";
  if (/\bhooks?\b|\bopening lines?\b/.test(text)) return "hooks";
  if (/\bangles?\b|\bideas\b/.test(text)) return "angles";
  if (/\bscripts?\b/.test(text)) return "script";
  if (/\bvideos?\b|\breels?\b/.test(text)) return "video_concept";
  if (/\bimages?\b|\bgraphics?\b|\bvisuals?\b/.test(text)) return "image_concept";
  if (/\bcalendar\b|\bschedule\b/.test(text)) return "calendar";
  return "post";
}

function draftPlatform(lowered: string): DraftPlatform {
  for (const platform of ["linkedin", "instagram", "tiktok", "youtube", "facebook"] as const) {
    if (hasWord(lowered, platform)) return platform;
  }
  if (lowered.search(THREADS_THE_PLATFORM) !== -1) return "threads";
  return hasWord(lowered, "x") || hasWord(lowered, "twitter") ? "x" : "any";
}

function routeWire(input: RouteMessageInput): unknown {
  const text = input.message.toLowerCase();
  if (CONTENT_VERBS.test(text) || CONTENT_ASKS.test(text)) {
    const count = /\b([1-9]|[12]\d|3[01])\b/.exec(text);
    return {
      reason: "The message asks for something to be written.",
      route: "content",
      research_question: null,
      content: { kind: draftKind(text), platform: draftPlatform(text), request: oneLine(input.message, 580), count: count ? Number(count[1]) : null },
    };
  }
  const wantsNew = /\b(search|find|look (for|up|into)|research|investigate|what about|how about|dig into|other|another|more examples|latest|compare)\b/.test(text);
  if (!input.context.hasReport || wantsNew) {
    const about = input.context.brief ? ` (about ${input.context.brief.topic.name})` : "";
    return {
      reason: input.context.hasReport ? "Answering needs posts the conversation does not hold yet." : "There is no research to answer from yet.",
      route: "research",
      research_question: oneLine(`${input.message}${about}`, 580),
      content: null,
    };
  }
  return { reason: "The evidence already gathered covers this.", route: "answer", research_question: null, content: null };
}

function answerWire(input: AnswerFollowUpInput, evidence: readonly EvidenceItem[]): unknown {
  const subject = input.brief?.topic.name ?? "this subject";
  if (evidence.length === 0) {
    return {
      text: `The conversation holds no posts to answer this from yet. New research on ${subject} is needed.`,
      evidence: [],
      followups: [oneLine(`What is working in ${subject} right now?`, 200)],
      needs_research: true,
    };
  }
  const proof = evidence.filter((item) => item.role !== "discussion");
  const used = cite(oneEach(proof.length > 0 ? proof : evidence, 3), 3);
  return {
    text: `From the posts already gathered: the ones that stand out on ${subject} are specific and lead with the lesson ${refsText(used)}.\n\nThat is a reading of these posts, not a rule. More examples would make it firmer.`,
    evidence: used,
    followups: [`Which of these would be easiest to adapt for ${subject}?`, `What do the weaker posts on ${subject} have in common?`].map((entry) => oneLine(entry, 200)),
    needs_research: false,
  };
}

const DRAFT_BODIES = [
  "Most people overcomplicate {topic}. Start with the one thing your customers actually ask about, and do that well before anything else.",
  "A lesson from our own work on {topic}: the unglamorous basics did more than every clever trick we tried. [your result here]",
  "If {topic} feels overwhelming, try this order: fix what is broken, improve what already works, and only then add something new.",
  "We changed one thing about how we handle {topic} last quarter. Here is what we changed and why. [your example here]",
  "The question we hear most about {topic} has a short answer. Here it is, without the jargon.",
  "Three checks we run before any {topic} project. None of them takes more than ten minutes.",
  "What nobody told us about {topic} when we started, and what we would tell a beginner today.",
  "A common belief about {topic} that did not hold up when we tested it ourselves. [your result here]",
] as const;

const DRAFT_ENDINGS = ["", " What would you add?", " Save it for the next time you need it.", " Reply if you want the full checklist.", " More on this next week."] as const;

const DAY_NAMES = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"] as const;

const DRAFT_TITLES: Record<DraftKind, string> = {
  post: "Post drafts",
  thread: "Thread draft",
  hooks: "Hooks",
  angles: "Content angles",
  video_concept: "Video concepts",
  script: "Script",
  image_concept: "Image concepts",
  calendar: "Content calendar",
};

function draftBody(kind: DraftKind, subject: string, index: number, count: number): string {
  const combos = DRAFT_BODIES.length * DRAFT_ENDINGS.length;
  const k = ((index % combos) + combos) % combos;
  const core = fill(DRAFT_BODIES[k % DRAFT_BODIES.length], subject);
  const ending = DRAFT_ENDINGS[Math.floor(k / DRAFT_BODIES.length)];
  switch (kind) {
    case "hooks":
      return core.split(/(?<=[.:])\s/)[0] ?? core;
    case "thread":
      return index === 0 ? `${core.split(/(?<=[.:])\s/)[0] ?? core} A short thread.` : index === count - 1 ? `That is the whole approach to ${subject}. Which part would you try first?` : core;
    case "angles":
      return `Angle: ${core} Develop it with one example of your own and one mistake to avoid.`;
    case "video_concept":
      return `Idea: ${core} Open on the result, walk through the steps, and close with the one thing to do today.`;
    case "script":
      return `Opening line: ${core.split(/(?<=[.:])\s/)[0] ?? core}\nThen: ${core} Close by asking what the viewer would try first.`;
    case "image_concept":
      return `The image shows a simple before-and-after for ${subject}. Caption: ${core}`;
    default:
      return core + ending;
  }
}

function contentWire(input: WriteContentInput, evidence: readonly EvidenceItem[], count: number): unknown {
  const subject = oneLine(input.brief?.topic.name ?? subjectFrom(input.request), 80);
  const aliases = evidence.map((item) => item.alias);
  const rejected = new Set(input.avoid.map((draft) => draft.trim()));
  // Earlier rejections move the starting point, so a second request never repeats the first.
  let shift = hash32(`${subject}|${input.kind}|${input.platform}`) + input.avoid.length * 7;
  const items: Record<string, unknown>[] = [];
  for (let index = 0; index < count; index++) {
    // The opening and closing posts of a thread are fixed; everything else rotates through the pool.
    let body = draftBody(input.kind, subject, input.kind === "thread" && (index === 0 || index === count - 1) ? index : index + shift, count);
    for (let tries = 0; rejected.has(body.trim()) && tries < DRAFT_BODIES.length * DRAFT_ENDINGS.length; tries++) {
      shift += 1;
      body = draftBody(input.kind, subject, index + shift, count);
    }
    items.push({
      label: input.kind === "calendar" ? (count <= 7 ? DAY_NAMES[index % 7] : `Day ${index + 1}`) : input.kind === "thread" ? `${index + 1}` : `Option ${index + 1}`,
      body,
      notes: input.kind === "video_concept" || input.kind === "script" ? "Film in one take at a desk; put the key line on screen as text." : input.kind === "image_concept" ? "Two panels, plain background, large type." : null,
      evidence: aliases.length > 0 ? [aliases[index % aliases.length]] : [],
    });
  }
  return {
    items,
    rationale: aliases.length > 0 ? "The drafts use what the strongest posts in the research have in common: one specific lesson, stated first. The wording is new." : "The drafts follow the request; there was no research evidence to build on.",
    title: oneLine(`${DRAFT_TITLES[input.kind]} on ${subject}`, 120),
  };
}

function topicsWire(input: ResolveTopicsInput, max: number): unknown {
  const names: string[] = [];
  for (const part of input.text.split(/[,;\n]|\band\b|&|\//i)) {
    const name = subjectFrom(part);
    if (name === "General interest" || names.some((existing) => existing.toLowerCase() === name.toLowerCase())) continue;
    names.push(name);
    if (names.length >= max) break;
  }
  return {
    topics: names.map((name) => ({ name, ...topicWords(name) })),
    focus_summary: names.length > 0 ? `Follows ${names.join(", ")}.` : "The text names no clear subject to follow.",
  };
}

function briefWire(input: WriteBriefInput, findings: WriteBriefInput["findings"]): unknown {
  const ordered = [...findings.filter((finding) => finding.isNew), ...findings.filter((finding) => !finding.isNew)];
  const first = ordered[0];
  return {
    know: ordered.slice(0, 4).map((finding) => ({
      finding: finding.alias,
      line: oneLine(`${finding.title}: ${finding.isNew ? "new today" : "still holding"} in ${finding.topic}, and worth a look before you plan your next post.`, 400),
    })),
    create: ordered.slice(0, 2).map((finding) => ({
      title: oneLine(`Your own take on: ${finding.title}`, 140),
      idea: `Take the insight behind this finding about ${finding.topic} and show it with one example from your own work. Keep it to a single lesson.`,
      hook: `What we learned about ${finding.topic} this week, in one example.`,
      format: "One post with a short follow-up reply",
      findings: [finding.alias],
    })),
    headline: oneLine(`Start with ${first.title} in ${first.topic}.`, 400),
  };
}

function gradeWire(input: GradeCreatorInput, handle: string, evidence: readonly EvidenceItem[]): unknown {
  const strong = evidence.filter((item) => item.role === "example");
  const best = cite(strong.length > 0 ? strong : evidence, 3);
  const others = cite([...evidence].reverse(), 2);
  return {
    what_works: evidence.length > 0 ? [{ observation: `The posts that did best lead with one clear lesson ${refsText(best)}.`, evidence: best }] : [],
    strengths: [{ point: "Posts regularly, so there is enough history to compare one post with another.", evidence: best.slice(0, 2) }],
    improvements: [{ point: "Open more posts with the result instead of the background, and compare how they do.", evidence: others }],
    themes: evidence.length > 0 ? ["practical lessons", "work in progress"] : [],
    recommendations: ["Repeat the format of the strongest post with a new example.", "Ask one direct question a week to invite replies."],
    summary:
      evidence.length > 0
        ? `@${handle} posts steadily, and a few posts stand clearly above the rest ${refsText(best)}. Demo mode: this reading comes from generated sample posts.`
        : `There are no measured posts for @${handle} yet, so nothing can be said about what works. Demo mode: generated sample data.`,
    headline: oneLine(`@${handle}: steady output, a few clear standouts`, 160),
  };
}

/* ------------------------------------------------------------------------------------------------
 * The provider
 * ---------------------------------------------------------------------------------------------- */

export const fakeProvider: ResearchProvider = {
  planResearch(ctx, input) {
    return run(ctx, { operation: "plan", seed: input.question }, () => checked("plan", planOutput(input), planWire(input)));
  },

  planRefinement(ctx, input) {
    const output = refinementOutput({ maxAngles: input.maxAngles, takenKeys: input.memory.map((angle) => angle.key) });
    return run(ctx, { operation: "refine", seed: `${input.brief.topic.name}|${input.memory.length}` }, () => checked("refine", output, refinementWire(input)));
  },

  searchPosts(ctx, input) {
    const seed = `${input.brief.topic.name}|${input.angle.key}|${input.fromDate}|${input.toDate}`;
    return run(ctx, { operation: "search", seed, lens: input.angle.lens }, (now) => buildSearch(input, now));
  },

  fetchTimeline(ctx, input) {
    return run(ctx, { operation: "baseline", seed: input.handle }, (now) => buildTimeline(input, now));
  },

  fetchPosts(ctx, input) {
    return run(ctx, { operation: "refresh", seed: input.posts.map((post) => post.id).join(",") }, (now) => buildPosts(input, now));
  },

  fetchProfile(ctx, input) {
    return run(ctx, { operation: "profile", seed: input.handle }, (now) => {
      const handle = normalizeHandle(input.handle);
      if (!handle) throw invalid("The account handle is not valid.");
      const toolCalls: ToolCallRecord[] = [{ name: "x_user_search", arguments: JSON.stringify({ query: handle }) }];
      const data = outcomeOf({ posts: [], language: "en", toolCalls, usersFetched: 1, profile: profileFor(accountFor(handle)), notes: `Demo provider: returned the generated profile of @${handle}.`, now });
      return { data, usage: searchUsage(1, 0, 1), toolCalls, fingerprint: fingerprint("profile", { handle: handle.toLowerCase() }) };
    });
  },

  judgeRelevance(ctx, input) {
    const posts = uniqueAliases(input.posts);
    const output = relevanceOutput(posts.map((post) => post.alias));
    return run(ctx, { operation: "relevance", seed: `${input.topic.name}|${posts.length}` }, () =>
      posts.length === 0 ? { data: { judgements: [] } } : checked("relevance", output, { judgements: posts.map((post) => judgeWire(input, post)) }),
    );
  },

  analysePosts(ctx, input) {
    const posts = uniqueAliases(input.posts);
    const output = analysisOutput(posts.map((post) => post.alias));
    return run(ctx, { operation: "analysis", seed: `${posts.length}|${posts[0]?.text ?? ""}` }, () =>
      posts.length === 0 ? { data: { analyses: [] } } : checked("analysis", output, { analyses: posts.map(analysisWire) }),
    );
  },

  writeReport(ctx, input) {
    const evidence = uniqueAliases(input.evidence);
    const output = reportOutput({ mode: input.brief.mode, evidence });
    return run(ctx, { operation: "synthesis", seed: `${input.brief.topic.name}|${evidence.length}` }, () => checked("synthesis", output, reportWire(input, evidence)));
  },

  routeMessage(ctx, input) {
    return run(ctx, { operation: "route", seed: input.message }, () => checked("route", routeOutput({ message: input.message }), routeWire(input)));
  },

  answerFollowUp(ctx, input) {
    const evidence = uniqueAliases(input.evidence);
    const output = answerOutput(evidence.map((item) => item.alias));
    return run(ctx, { operation: "answer", seed: input.message }, () => checked("answer", output, answerWire(input, evidence)));
  },

  writeContent(ctx, input) {
    const evidence = uniqueAliases(input.evidence);
    const count = clampInt(input.count, 1, 31);
    const output = contentOutput({ aliases: evidence.map((item) => item.alias), count });
    return run(ctx, { operation: "content", seed: `${input.request}|${input.kind}|${count}` }, () => checked("content", output, contentWire(input, evidence, count)));
  },

  resolveTopics(ctx, input) {
    const max = clampInt(input.max, 1, 12);
    return run(ctx, { operation: "topics", seed: input.text }, () => checked("topics", topicsOutput(max), topicsWire(input, max)));
  },

  analyseLens(ctx, input) {
    const evidence = uniqueAliases(input.evidence);
    const max = clampInt(input.max, 1, 12);
    const output = lensOutput({ lens: input.lens, evidence, max });
    return run(ctx, { operation: "lens", seed: `${input.lens}|${input.topic.name}|${evidence.length}`, lens: input.lens }, () => checked("lens", output, lensWire(input, evidence, max)));
  },

  writeBrief(ctx, input) {
    const findings = uniqueAliases(input.findings);
    const output = briefOutput(findings.map((finding) => finding.alias));
    return run(ctx, { operation: "brief", seed: `${findings.length}|${findings[0]?.title ?? ""}` }, () => {
      if (findings.length === 0) throw invalid("A briefing needs at least one finding.");
      return checked("brief", output, briefWire(input, findings));
    });
  },

  gradeCreator(ctx, input) {
    const evidence = uniqueAliases(input.evidence);
    const output = gradeOutput(evidence.map((item) => item.alias));
    return run(ctx, { operation: "grade", seed: input.handle }, () => {
      const handle = normalizeHandle(input.handle);
      if (!handle) throw invalid("The account handle is not valid.");
      return checked("grade", output, gradeWire(input, handle, evidence));
    });
  },
};

/** The health-page probe in demo mode: answers at once, costs nothing. */
export function fakeProbe(ctx: CallContext, model: string): Promise<OpResult<{ reply: string }>> {
  return run(ctx, { operation: "probe", seed: model }, () => ({ data: { reply: "ok" } }));
}
