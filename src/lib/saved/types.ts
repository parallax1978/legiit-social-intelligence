/**
 * The customer's Saved library: what the app, the REST API, the MCP server and the browser
 * extension receive about saved posts, findings, research and drafts, plus the pure rules for the
 * free text a customer attaches to them (notes and tags), saved-post links and page cursors.
 *
 * Everything a customer saves is private to them. Notes and tags are private free text: they are
 * stored on the saved item and never copied anywhere else.
 *
 * Pure: no I/O. Safe to import from client components.
 */
import type { Finding, FindingKind } from "@/lib/feed/types";
import { isValidPostId, parsePostUrl } from "@/lib/intel/snowflake";
import { ResearchError } from "@/lib/research/errors";
import type { DraftKind, DraftPlatform, EvidenceItem, RunPhase, RunStatus } from "@/lib/research/types";

/* ------------------------------------------------------------------------------------------------
 * Vocabulary and limits
 * ---------------------------------------------------------------------------------------------- */

export const SAVED_KINDS = ["post", "finding", "research", "draft"] as const;
export type SavedKind = (typeof SAVED_KINDS)[number];

/** Where a save came from (stored on the item; the app is the default). */
export const SAVE_SOURCES = ["app", "extension", "api", "mcp"] as const;
export type SaveSource = (typeof SAVE_SOURCES)[number];

export const SAVED_KIND_LABEL: Record<SavedKind, string> = {
  post: "Posts",
  finding: "Findings",
  research: "Research",
  draft: "Drafts",
};

export const SAVED_LIMITS = {
  /** Saved items one customer may keep. */
  maxItems: 2000,
  /** Characters in a note. */
  noteMax: 500,
  /** Tags on one item. */
  maxTags: 8,
  /** Characters in one tag. */
  tagMax: 24,
  /** Items per page of the Saved list. */
  pageMax: 50,
  pageDefault: 20,
  /** Characters of a search that are used. */
  queryMax: 100,
  /** Posts we have never measured that one customer may have read for saving, per day (UTC). */
  newPostReadsPerDay: 40,
} as const;

export function isSavedKind(value: unknown): value is SavedKind {
  return typeof value === "string" && (SAVED_KINDS as readonly string[]).includes(value);
}

export function isSaveSource(value: unknown): value is SaveSource {
  return typeof value === "string" && (SAVE_SOURCES as readonly string[]).includes(value);
}

/* ------------------------------------------------------------------------------------------------
 * Views
 * ---------------------------------------------------------------------------------------------- */

/**
 * A saved post as it can be shown now.
 * - available: measured and classed; `evidence` carries the post exactly as measured, its class
 *   (Low reach included, labelled as such), the engine's factual sentence and when the numbers were
 *   observed. `proven` is true only for a Breakout or a High performer that counts as proof.
 * - measuring: in the library but not classed yet; shown without numbers.
 * - unavailable: removed, deleted or set aside since it was saved; shown without its content.
 */
export type SavedPostView =
  | {
      state: "available";
      postId: string;
      url: string;
      evidence: EvidenceItem;
      /** Customer-facing class name (Breakout, High performer, Emerging, Discussion, Low reach). */
      classLabel: string;
      proven: boolean;
      /** When the numbers were observed (ISO 8601), null when no number was ever observed. */
      observedAt: string | null;
    }
  | { state: "measuring"; postId: string; url: string; handle: string; displayName: string | null; text: string; postedAt: string; message: string }
  | { state: "unavailable"; postId: string | null; message: string };

/**
 * A saved finding.
 * - current: still standing; the full finding.
 * - no_longer_current: expired or replaced; only what it was called is kept.
 * - unavailable: withdrawn; nothing of it is shown.
 */
export type SavedFindingView =
  | { state: "current"; findingId: string; finding: Finding }
  | { state: "no_longer_current"; findingId: string; title: string; kind: FindingKind | null; topic: { id: string; slug: string; name: string } | null; message: string }
  | { state: "unavailable"; findingId: string | null; message: string };

export type SavedResearchView =
  | {
      state: "available";
      sessionId: string;
      title: string;
      status: "active" | "archived";
      /** The most recent investigation in the conversation. */
      lastRun: { id: string; status: RunStatus; phase: RunPhase } | null;
      lastMessageAt: string;
    }
  | { state: "unavailable"; sessionId: string | null; message: string };

export type SavedDraftView =
  | {
      state: "available";
      draftId: string;
      sessionId: string | null;
      title: string;
      kind: DraftKind;
      platform: DraftPlatform | null;
      status: "pending" | "ready" | "failed";
      createdAt: string;
    }
  | { state: "unavailable"; draftId: string | null; message: string };

type SavedItemBase = {
  id: string;
  note: string | null;
  tags: string[];
  source: SaveSource;
  /** When it was saved (ISO 8601). */
  savedAt: string;
};

export type SavedItemView =
  | (SavedItemBase & { kind: "post"; post: SavedPostView })
  | (SavedItemBase & { kind: "finding"; finding: SavedFindingView })
  | (SavedItemBase & { kind: "research"; research: SavedResearchView })
  | (SavedItemBase & { kind: "draft"; draft: SavedDraftView });

export type SavedPage = { items: SavedItemView[]; nextCursor: string | null };

export type SavedFilter = {
  kind?: SavedKind;
  tag?: string;
  /** Matches notes, tags, titles and — for posts — the post's text and its author's handle or name. */
  q?: string;
  /** 1–50, default 20. */
  limit?: number;
  cursor?: string | null;
};

/** Which of the given targets the customer has saved: target id → saved item id. */
export type SavedState = {
  posts: Record<string, string>;
  findings: Record<string, string>;
  research: Record<string, string>;
  drafts: Record<string, string>;
};

export type SavedTag = { tag: string; count: number };

/* ------------------------------------------------------------------------------------------------
 * Customer-facing messages
 * ---------------------------------------------------------------------------------------------- */

export const SAVED_MESSAGES = {
  postUnavailable: "This post is no longer available.",
  postMeasuring: "We're still measuring this post.",
  findingNoLongerCurrent: "This finding is no longer current.",
  findingUnavailable: "This finding is no longer available.",
  researchUnavailable: "This research is no longer available.",
  draftUnavailable: "This draft is no longer available.",
  limitReached: "You've reached the limit for saved items — remove some to add more.",
  readUnavailable: "We couldn't read that post just now. It may be private or deleted — or try again in a minute.",
  blockedPost: "That post isn't available.",
  readsPaused: "Saving posts we haven't measured yet is paused for a short while. Posts we already measure can still be saved. Please try again soon.",
  notFound: "We couldn't find that item in your saved library.",
} as const;

/* ------------------------------------------------------------------------------------------------
 * Notes and tags
 * ---------------------------------------------------------------------------------------------- */

/** Control and invisible formatting characters; newlines and tabs are kept. */
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F​-‏‪-‮⁠-⁤﻿]/g;

/** Length in characters as a person counts them (an emoji is one, not two). */
function codePoints(text: string): number {
  return Array.from(text).length;
}

/**
 * A note as stored: control characters removed, line endings unified, at most three blank lines in
 * a row, trimmed. Empty means no note (null). Longer than 500 characters → invalid_input.
 */
export function normalizeNote(input: unknown): string | null {
  if (input === null || input === undefined) return null;
  if (typeof input !== "string") throw new ResearchError("invalid_input", "A note must be text.");
  const clean = input.normalize("NFC").replace(CONTROL, "").replace(/\r\n?/g, "\n").replace(/\n{4,}/g, "\n\n\n").trim();
  if (clean === "") return null;
  if (codePoints(clean) > SAVED_LIMITS.noteMax) throw new ResearchError("invalid_input", `Notes can be up to ${SAVED_LIMITS.noteMax} characters.`);
  return clean;
}

const TAG_RE = /^[\p{L}\p{N}](?:[\p{L}\p{N} -]*[\p{L}\p{N}])?$/u;

/**
 * One tag as stored, or null when nothing is left of it: lower-cased, a leading "#" dropped, spaces
 * collapsed, dashes and spaces trimmed from the ends. Returns the reason when it cannot be a tag.
 */
export function cleanTag(input: string): { tag: string | null; problem: string | null } {
  const tag = input
    .normalize("NFC")
    .replace(CONTROL, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/^[\s#-]+|[\s-]+$/g, "");
  if (tag === "") return { tag: null, problem: null };
  if (codePoints(tag) > SAVED_LIMITS.tagMax) return { tag: null, problem: `Each tag can be up to ${SAVED_LIMITS.tagMax} characters.` };
  if (!TAG_RE.test(tag)) return { tag: null, problem: "Tags can contain letters, numbers, spaces and dashes only." };
  return { tag, problem: null };
}

/** A tag list as stored: cleaned, duplicates and empty tags removed, at most 8. Anything else → invalid_input. */
export function normalizeTags(input: unknown): string[] {
  if (input === null || input === undefined) return [];
  if (!Array.isArray(input)) throw new ResearchError("invalid_input", "Tags must be a list of words.");
  const out: string[] = [];
  for (const raw of input) {
    if (typeof raw !== "string") throw new ResearchError("invalid_input", "Tags must be a list of words.");
    const { tag, problem } = cleanTag(raw);
    if (problem) throw new ResearchError("invalid_input", problem);
    if (tag !== null && !out.includes(tag)) out.push(tag);
  }
  if (out.length > SAVED_LIMITS.maxTags) throw new ResearchError("invalid_input", `You can add up to ${SAVED_LIMITS.maxTags} tags.`);
  return out;
}

/* ------------------------------------------------------------------------------------------------
 * Search
 * ---------------------------------------------------------------------------------------------- */

/** The words of a search, lower-cased (at most 8 words from the first 100 characters). Empty → no search. */
export function searchTokens(q: unknown): string[] {
  if (typeof q !== "string") return [];
  const text = q.normalize("NFC").replace(CONTROL, " ").toLowerCase().slice(0, SAVED_LIMITS.queryMax);
  const words = text
    .split(/\s+/)
    .map((w) => w.replace(/^[@#]+/, ""))
    .filter((w) => w !== "");
  return [...new Set(words)].slice(0, 8);
}

/** True when every word of the search appears somewhere in the given texts (case-insensitive). */
export function matchesTokens(texts: readonly (string | null | undefined)[], tokens: readonly string[]): boolean {
  if (tokens.length === 0) return true;
  const haystack = texts
    .filter((t): t is string => typeof t === "string" && t !== "")
    .map((t) => t.normalize("NFC").toLowerCase())
    .join("\n");
  return tokens.every((token) => haystack.includes(token));
}

/* ------------------------------------------------------------------------------------------------
 * Post links
 * ---------------------------------------------------------------------------------------------- */

const MAX_URL = 2048;
const BARE_HOST = /^(?:www\.|mobile\.|m\.)?(?:x|twitter)\.com\//i;

/**
 * The X post a link points to: { id, handle } for x.com and twitter.com post links (www., mobile.
 * and m. hosts, "/i/status/" and "/i/web/status/" forms, query strings and photo/video suffixes
 * allowed, the scheme may be left out). Anything else — other sites, profiles, search pages, links
 * with a port or credentials, ids that are not X post ids — is null.
 */
export function parseSavedPostUrl(input: unknown): { id: string; handle: string | null } | null {
  if (typeof input !== "string") return null;
  let text = input.trim();
  if (text === "" || text.length > MAX_URL) return null;
  if (BARE_HOST.test(text)) text = `https://${text}`;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username !== "" || url.password !== "" || url.port !== "") return null;
  const parsed = parsePostUrl(url.toString());
  if (!parsed || !isValidPostId(parsed.id)) return null;
  return parsed;
}

export const INVALID_POST_LINK = "Paste a link to a post on X, like https://x.com/name/status/1234567890123456789.";

/* ------------------------------------------------------------------------------------------------
 * Page cursors (keyset: newest first, then id)
 * ---------------------------------------------------------------------------------------------- */

export type SavedCursor = {
  /** created_at of the last item on the previous page, exactly as the database returned it. */
  at: string;
  id: string;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TIMESTAMP_RE = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}(?::?\d{2})?)$/;

function toBase64Url(text: string): string {
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(text: string): string | null {
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(text)) return null;
  const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4);
  try {
    return atob(padded);
  } catch {
    return null;
  }
}

/**
 * A database timestamp as microseconds since the epoch (exact: the database keeps microseconds,
 * which a JavaScript Date would lose). Null when it is not a timestamp.
 */
export function timestampMicros(value: string): number | null {
  const m = TIMESTAMP_RE.exec(value);
  if (!m) return null;
  const [, date, time, fraction = "", zone] = m;
  let offset = zone;
  if (/^[+-]\d{2}$/.test(zone)) offset = `${zone}:00`;
  else if (/^[+-]\d{4}$/.test(zone)) offset = `${zone.slice(0, 3)}:${zone.slice(3)}`;
  const ms = Date.parse(`${date}T${time}${offset}`);
  if (!Number.isFinite(ms)) return null;
  return ms * 1000 + Number(fraction.padEnd(6, "0"));
}

export function encodeSavedCursor(cursor: SavedCursor): string {
  return toBase64Url(`${cursor.at}|${cursor.id.toLowerCase()}`);
}

/**
 * Read a cursor made by encodeSavedCursor. No cursor (null, undefined, "") → null (first page).
 * Anything unreadable → invalid_input: a cursor is never passed on to the database unchecked.
 */
export function decodeSavedCursor(value: string | null | undefined): SavedCursor | null {
  if (value === null || value === undefined || value === "") return null;
  const raw = typeof value === "string" ? fromBase64Url(value) : null;
  const sep = raw ? raw.lastIndexOf("|") : -1;
  if (raw && sep > 0) {
    const at = raw.slice(0, sep);
    const id = raw.slice(sep + 1);
    if (timestampMicros(at) !== null && UUID_RE.test(id)) return { at, id: id.toLowerCase() };
  }
  throw new ResearchError("invalid_input", "That page of your saved items is out of date. Start again from the first page.");
}

/** Newest first, then by id (descending), the same order the database query uses. */
export function compareSavedOrder(a: SavedCursor, b: SavedCursor): number {
  const ta = timestampMicros(a.at) ?? 0;
  const tb = timestampMicros(b.at) ?? 0;
  if (ta !== tb) return tb - ta;
  const ia = a.id.toLowerCase();
  const ib = b.id.toLowerCase();
  return ia === ib ? 0 : ia < ib ? 1 : -1;
}

/** True when `item` comes after `cursor` in the list order (belongs on a later page). */
export function isAfterCursor(item: SavedCursor, cursor: SavedCursor | null): boolean {
  return cursor === null || compareSavedOrder(cursor, item) < 0;
}

/** Page size within 1–50 (default 20). */
export function clampPageSize(limit: unknown): number {
  if (typeof limit !== "number" || !Number.isFinite(limit)) return SAVED_LIMITS.pageDefault;
  return Math.min(Math.max(Math.floor(limit), 1), SAVED_LIMITS.pageMax);
}
