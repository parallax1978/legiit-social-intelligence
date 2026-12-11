/**
 * Watchlists: the creators and topics a customer chose to keep an eye on, and what the library
 * already holds about them. Lists, their names and their items are private to the customer.
 *
 * Pure: no I/O. Safe to import from client components.
 */
import { z } from "zod";
import type { Finding } from "@/lib/feed/types";
import { normalizeHandle } from "@/lib/intel/snowflake";
import { ResearchError } from "@/lib/research/errors";
import type { EvidenceItem } from "@/lib/research/types";

export const WATCHLIST_LIMITS = {
  /** Lists one customer may keep. */
  maxLists: 10,
  /** Creators and topics on one list. */
  maxItems: 50,
  /** Characters in a list name. */
  nameMax: 60,
  /** Accounts we have never measured that one customer may have looked up, per day (UTC). */
  lookupsPerDay: 20,
  /** Recent activity covers posts published in this many days. */
  activityDays: 14,
  /** Recent posts shown per watched creator, and in total. */
  postsPerCreator: 5,
  postsTotal: 40,
  /** Newest findings shown per watched topic. */
  findingsPerTopic: 3,
} as const;

/* ------------------------------------------------------------------------------------------------
 * Views
 * ---------------------------------------------------------------------------------------------- */

export type WatchlistSummary = {
  id: string;
  name: string;
  itemCount: number;
  creatorCount: number;
  topicCount: number;
  createdAt: string;
  updatedAt: string;
};

/** The public grade a creator report left on the account, if one exists. */
export type CreatorGradeSummary = {
  grade: "A" | "B" | "C" | "D" | null;
  score: number | null;
  postsMeasured: number;
  generatedAt: string;
};

export type WatchedCreatorView = {
  itemId: string;
  kind: "creator";
  addedAt: string;
  creator:
    | {
        state: "available";
        id: string;
        handle: string;
        displayName: string | null;
        /** Link to the account on X. */
        url: string;
        /** Follower count as last observed; null when it was never shown. */
        followers: number | null;
        /** When that follower count was observed (ISO 8601). */
        followersObservedAt: string | null;
        grade: CreatorGradeSummary | null;
      }
    | { state: "unavailable"; id: string | null; message: string };
};

export type WatchedTopicView = {
  itemId: string;
  kind: "topic";
  addedAt: string;
  topic:
    | {
        state: "available";
        id: string;
        slug: string;
        name: string;
        status: "active" | "candidate" | "paused" | "merged";
        /** Current findings on the topic. */
        findingCount: number;
      }
    | { state: "unavailable"; id: string | null; message: string };
};

export type WatchlistItemView = WatchedCreatorView | WatchedTopicView;

/** A recent library post by a watched creator: measured, classed, never a Low reach post. */
export type CreatorActivity = {
  creatorId: string;
  handle: string;
  evidence: EvidenceItem;
  classLabel: string;
  proven: boolean;
  /** First seen by us after the time the caller gave as the last visit. */
  isNew: boolean;
};

/** A current finding on a watched topic. */
export type TopicActivity = {
  topicId: string;
  finding: Finding;
  isNew: boolean;
};

export type WatchlistView = {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  items: WatchlistItemView[];
  activity: {
    /** Posts published within this many days. */
    windowDays: number;
    /** Proven examples first, then early signals, then the rest; at most 5 per creator and 40 in all. */
    posts: CreatorActivity[];
    /** Newest first; at most 3 per topic. */
    findings: TopicActivity[];
  };
};

export const WATCHLIST_MESSAGES = {
  creatorUnavailable: "This account is no longer available.",
  topicUnavailable: "This topic is no longer available.",
  notFound: "We couldn't find that watchlist.",
  itemNotFound: "We couldn't find that item on this watchlist.",
  listLimit: `You can have up to ${WATCHLIST_LIMITS.maxLists} watchlists. Delete one to make another.`,
  itemLimit: `A watchlist can hold up to ${WATCHLIST_LIMITS.maxItems} creators and topics. Remove some to add more.`,
  lookupUnavailable: "We couldn't look up that account just now. Check the handle, or try again in a minute.",
  blockedCreator: "That account isn't available.",
  lookupsPaused: "Adding accounts we haven't measured yet is paused for a short while. Accounts we already know can still be added. Please try again soon.",
  invalidHandle: "Enter an X handle like @name, or a link to a profile on X.",
  topicNotFound: "We couldn't find that topic.",
} as const;

/* ------------------------------------------------------------------------------------------------
 * Pure rules
 * ---------------------------------------------------------------------------------------------- */

const CONTROL = /[\u0000-\u001F\u007F-\u009F​-‏‪-‮⁠-⁤﻿]/g;

/** A list name as stored: control characters removed, spaces collapsed, 1–60 characters. Otherwise invalid_input. */
export function normalizeWatchlistName(input: unknown): string {
  if (typeof input !== "string") throw new ResearchError("invalid_input", "Give the watchlist a name.");
  const name = input.normalize("NFC").replace(CONTROL, " ").replace(/\s+/g, " ").trim();
  if (name === "") throw new ResearchError("invalid_input", "Give the watchlist a name.");
  if (Array.from(name).length > WATCHLIST_LIMITS.nameMax) throw new ResearchError("invalid_input", `Watchlist names can be up to ${WATCHLIST_LIMITS.nameMax} characters.`);
  return name;
}

const BARE_HOST = /^(?:www\.|mobile\.|m\.)?(?:x|twitter)\.com\//i;

/**
 * The X handle a customer typed: "@name", "name", or a link to the profile (or to one of its posts)
 * on x.com or twitter.com, with or without the scheme. Null for anything else.
 */
export function parseWatchHandle(input: unknown): string | null {
  if (typeof input !== "string") return null;
  let text = input.trim();
  if (text === "" || text.length > 300) return null;
  if (BARE_HOST.test(text)) text = `https://${text}`;
  text = text.replace(/^(https?:\/\/)m\./i, "$1mobile.");
  return normalizeHandle(text);
}

const GradeSummarySchema = z.object({
  grade: z.enum(["A", "B", "C", "D"]).nullable(),
  score: z.number().min(0).max(100).nullable(),
  postsMeasured: z.number().int().nonnegative(),
  generated_at: z.string(),
});

/** The public grade summary stored on a creator, or null when there is none or it cannot be read. */
export function parseGradeSummary(value: unknown): CreatorGradeSummary | null {
  const parsed = GradeSummarySchema.safeParse(value);
  if (!parsed.success) return null;
  return { grade: parsed.data.grade, score: parsed.data.score, postsMeasured: parsed.data.postsMeasured, generatedAt: parsed.data.generated_at };
}

/**
 * Activity order: 0 = proven example (Breakout, or a High performer that counts as proof),
 * 1 = early signal (Emerging), 2 = everything else that may be shown.
 */
export type ActivityGroup = 0 | 1 | 2;

export type ActivityCandidate = { id: string; creatorId: string; postedAt: number; group: ActivityGroup };

function byActivity(a: ActivityCandidate, b: ActivityCandidate): number {
  return a.group - b.group || b.postedAt - a.postedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/**
 * Choose what to show of watched creators' recent posts: per creator the best `perCreator` (proven
 * first, then emerging, then the rest; newest first within each), then the best `total` overall in
 * the same order. Pure.
 */
export function pickActivity<T extends ActivityCandidate>(candidates: readonly T[], opts: { perCreator: number; total: number }): T[] {
  const byCreator = new Map<string, T[]>();
  for (const c of candidates) {
    const list = byCreator.get(c.creatorId) ?? [];
    list.push(c);
    byCreator.set(c.creatorId, list);
  }
  const kept: T[] = [];
  for (const list of byCreator.values()) kept.push(...[...list].sort(byActivity).slice(0, Math.max(0, opts.perCreator)));
  return kept.sort(byActivity).slice(0, Math.max(0, opts.total));
}

/** Up to `perTopic` findings per topic, keeping the given order (newest first). Pure. */
export function capPerTopic<T extends { topicId: string }>(items: readonly T[], perTopic: number): T[] {
  const used = new Map<string, number>();
  const out: T[] = [];
  for (const item of items) {
    const n = used.get(item.topicId) ?? 0;
    if (n >= perTopic) continue;
    used.set(item.topicId, n + 1);
    out.push(item);
  }
  return out;
}
