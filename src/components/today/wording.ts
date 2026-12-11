/**
 * Customer-facing wording and small pure helpers for the Intelligence dashboard.
 *
 * Pure: no I/O, no server-only imports, so server and client components can both use it.
 */
import type { DraftKind } from "@/lib/research/types";
import type { Finding, FindingKind } from "@/lib/feed/types";

/** How a topic's research is going, in plain words. */
export type TopicStatus = "ready" | "researching" | "queued";

export const TOPIC_STATUS_LABEL: Record<TopicStatus, string> = {
  ready: "Ready",
  researching: "Researching now",
  queued: "Starting soon",
};

export const TOPIC_STATUS_HELP: Record<TopicStatus, string> = {
  ready: "Findings on this topic are on your dashboard.",
  researching: "We are searching X and measuring posts on this topic right now.",
  queued: "Research on this topic is waiting its turn and starts shortly.",
};

export const KIND_LABEL: Record<FindingKind, string> = {
  standout_post: "Standout post",
  emerging_topic: "Emerging subject",
  trend: "Trend",
  pattern: "What keeps working",
  audience_voice: "From the audience",
  debate: "Debate",
  opportunity: "Idea for you",
  creator_to_watch: "Creator to watch",
};

export const PATTERN_KIND_LABEL: Record<string, string> = {
  hook: "Opening",
  topic: "Subject",
  angle: "Angle",
  format: "Format",
  structure: "Structure",
  emotion: "Emotion",
  timing: "Timing",
  narrative: "Story",
};

export const VOICE_KIND_LABEL: Record<string, string> = {
  frustration: "Frustration",
  question: "Question",
  desire: "Wish",
  objection: "Objection",
  belief: "Belief",
};

/** The strength of a finding's evidence, in plain words. */
export function evidenceLevelLabel(level: Finding["evidenceLevel"]): string {
  return level === "demonstrated" ? "Demonstrated" : "Early signal";
}

export function evidenceLevelHelp(level: Finding["evidenceLevel"]): string {
  return level === "demonstrated"
    ? "Backed by repeated evidence from more than one source, or confirmed on a second check."
    : "An early sign worth watching. It is not proof yet.";
}

function count(n: number, one: string, many: string): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
}

/** "3 posts from 2 creators" — what a finding rests on, from its own counts. */
export function evidenceSummary(finding: Pick<Finding, "evidenceCount" | "independentCreators" | "body">): string {
  const posts = Math.max(finding.evidenceCount, finding.body.evidence.length);
  if (posts <= 0) return "No posts attached";
  const creators = finding.independentCreators;
  if (creators > 0 && creators !== posts) return `${count(posts, "post", "posts")} from ${count(creators, "creator", "creators")}`;
  if (creators > 1 && creators === posts) return `${count(posts, "post", "posts")} from as many creators`;
  return count(posts, "post", "posts");
}

/** "3 posts from 2 creators" — for the posts actually shown. */
export function postsFromCreators(items: readonly { handle: string }[]): string {
  const posts = items.length;
  const creators = new Set(items.map((item) => item.handle.toLowerCase())).size;
  if (posts === 0) return "No posts to show";
  if (creators > 1 && creators < posts) return `${count(posts, "post", "posts")} from ${count(creators, "creator", "creators")}`;
  if (creators > 1) return `${count(posts, "post", "posts")} from as many creators`;
  return posts === 1 ? "1 post" : `${count(posts, "post", "posts")} from 1 creator`;
}

/* ------------------------------------------------------------------------------------------------
 * Evidence references in finding text ("[P1]", "[P1, P2]")
 * ---------------------------------------------------------------------------------------------- */

export type TextPart = { type: "text"; value: string } | { type: "refs"; aliases: string[] };

const REF_PATTERN = /\[(P\d{1,3}(?:\s*,\s*P\d{1,3})*)\]/g;

/**
 * Split finding text into plain text and evidence references. References to posts the finding
 * does not carry are dropped (with the space before them), so a reader never sees a dead chip.
 */
export function splitRefs(text: string, known: ReadonlySet<string>): TextPart[] {
  const parts: TextPart[] = [];
  let last = 0;
  for (const match of text.matchAll(REF_PATTERN)) {
    const at = match.index ?? 0;
    if (at > last) parts.push({ type: "text", value: text.slice(last, at) });
    const aliases = (match[1] ?? "")
      .split(",")
      .map((a) => a.trim())
      .filter((a) => known.has(a));
    if (aliases.length > 0) parts.push({ type: "refs", aliases });
    else if (parts.length > 0) {
      const prev = parts[parts.length - 1];
      if (prev.type === "text") prev.value = prev.value.replace(/\s+$/, "");
    }
    last = at + match[0].length;
  }
  if (last < text.length) parts.push({ type: "text", value: text.slice(last) });
  // Tidy: no space left before punctuation after removing a reference.
  return parts
    .map((part, i) => (part.type === "text" && i > 0 && parts[i - 1]?.type === "text" ? { ...part, value: part.value.replace(/^\s+(?=[.,;:!?])/, "") } : part))
    .filter((part) => part.type === "refs" || part.value.length > 0);
}

/** Text with every evidence reference removed (for short previews and accessible names). */
export function stripRefs(text: string): string {
  return text
    .replace(REF_PATTERN, "")
    .replace(/\s+([.,;:!?])/g, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/** The id an evidence post gets inside one finding, so references can point at it. */
export function evidenceAnchor(findingId: string, alias: string): string {
  return `ev-${findingId}-${alias}`;
}

export function findingAnchor(findingId: string): string {
  return `finding-${findingId}`;
}

/* ------------------------------------------------------------------------------------------------
 * Drafting from an idea
 * ---------------------------------------------------------------------------------------------- */

/** The kind of draft that best fits an idea's suggested format. */
export function draftKindFor(format: string | null | undefined): DraftKind {
  const f = (format ?? "").toLowerCase();
  if (/\bthread\b/.test(f)) return "thread";
  if (/\bscript\b/.test(f)) return "script";
  if (/\b(video|reel|reels|short|shorts|clip|tiktok)\b/.test(f)) return "video_concept";
  if (/\b(image|carousel|infographic|graphic|chart|photo|slides?)\b/.test(f)) return "image_concept";
  if (/\b(calendar|schedule|series)\b/.test(f)) return "calendar";
  return "post";
}

export const DRAFT_KIND_NOUN: Record<DraftKind, string> = {
  post: "post options",
  thread: "a thread",
  hooks: "hooks",
  angles: "angles",
  video_concept: "video concepts",
  script: "a script",
  image_concept: "image concepts",
  calendar: "a content calendar",
};

export const MAX_DRAFT_REQUEST = 1000;

/** The request handed to content generation for an idea. Plain, bounded, no private text. */
export function draftRequest(
  idea: { title: string; summary?: string | null; hook?: string | null; format?: string | null; angle?: string | null; audience?: string | null },
  kind: DraftKind,
): string {
  const lines = [
    `Write ${DRAFT_KIND_NOUN[kind]} based on this idea: ${idea.title.trim().replace(/[.!?]+$/, "")}.`,
    idea.summary ? `What it covers: ${idea.summary.trim()}` : null,
    idea.hook ? `Opening to build on (rewrite it in my own words): ${idea.hook.trim()}` : null,
    idea.format ? `Suggested format: ${idea.format.trim()}` : null,
    idea.audience ? `For: ${idea.audience.trim()}` : null,
    idea.angle ? `My angle: ${idea.angle.trim()}` : null,
  ].filter((line): line is string => Boolean(line));
  const text = lines.join("\n");
  return text.length > MAX_DRAFT_REQUEST ? `${text.slice(0, MAX_DRAFT_REQUEST - 1).trimEnd()}…` : text;
}

/* ------------------------------------------------------------------------------------------------
 * Dates
 * ---------------------------------------------------------------------------------------------- */

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** "Friday, December 11" for a UTC calendar day. */
export function longDateUTC(value: Date): string {
  return `${WEEKDAYS[value.getUTCDay()]}, ${MONTHS[value.getUTCMonth()]} ${value.getUTCDate()}`;
}

/** "Friday, December 11" in the customer's time zone; UTC when none is set or it is not valid. */
export function longDateIn(value: Date, timeZone: string | null | undefined): string {
  if (!timeZone) return longDateUTC(value);
  try {
    return new Intl.DateTimeFormat("en-US", { weekday: "long", month: "long", day: "numeric", timeZone }).format(value);
  } catch {
    return longDateUTC(value);
  }
}

/** "Wednesday, December 9" for a brief's calendar day ("2026-12-09"); null when it is not a date. */
export function briefDayLabel(day: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return null;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return Number.isNaN(date.getTime()) ? null : longDateUTC(date);
}
