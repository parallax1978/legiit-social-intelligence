/**
 * The Research workspace's customer-facing words in one place: status names, depth timings, how
 * much weight a report can bear, and what to say when research stops short. Pure: safe in server
 * and client components.
 *
 * Internal vocabulary never appears here. The engine's sufficiency reasons (`quality.reasons`) are
 * codes for operators and are deliberately never shown; the customer sees the report's own
 * limitations, which are written as sentences.
 */
import type { Classification } from "@/lib/intel/types";
import type { Report, RunPhase, RunStatus } from "@/lib/research/types";
import type { ResearchDepth, SessionSummary } from "@/lib/research/views";

export const DEPTHS: readonly ResearchDepth[] = ["quick", "standard", "deep"];

/** How long each depth usually takes, in words a customer can plan around. */
export const DEPTH_TIME: Record<ResearchDepth, string> = {
  quick: "Usually a couple of minutes",
  standard: "Usually about 5 minutes",
  deep: "Often 10 minutes or more",
};

export const EXAMPLE_QUESTIONS: readonly string[] = [
  "Which hooks are working for fitness coaches on X this month?",
  "What are small business owners frustrated about with AI tools right now?",
  "Which posts about remote work broke out last week, and why?",
  "What content formats are growing for B2B SaaS founders on X?",
];

export type StatusTone = "neutral" | "accent" | "positive" | "caution" | "danger";

/** A short status for a conversation in the list. */
export function summaryStatus(summary: Pick<SessionSummary, "lastRun">): { label: string; tone: StatusTone } {
  const run = summary.lastRun;
  if (!run) return { label: "Conversation", tone: "neutral" };
  return runStatus(run.status);
}

export function runStatus(status: RunStatus): { label: string; tone: StatusTone } {
  switch (status) {
    case "queued":
    case "running":
      return { label: "Researching…", tone: "accent" };
    case "complete":
      return { label: "Ready", tone: "positive" };
    case "partial":
      return { label: "Partial report", tone: "caution" };
    case "failed":
      return { label: "Didn't finish", tone: "danger" };
    case "cancelled":
      return { label: "Stopped", tone: "neutral" };
  }
}

export function isLiveStatus(status: RunStatus): boolean {
  return status === "queued" || status === "running";
}

export function isFinished(status: RunStatus): boolean {
  return status === "complete" || status === "partial";
}

/** One line for the phase a live investigation is in. */
export const PHASE_LINE: Record<RunPhase, string> = {
  planning: "Understanding your question",
  searching: "Searching X",
  evaluating: "Reading and measuring the posts we found",
  refining: "Looking again with a different approach",
  verifying: "Comparing with each creator's usual results",
  writing: "Writing your report",
  done: "Finishing up",
};

export const CONFIDENCE: Record<Report["confidence"], { label: string; help: string; tone: "positive" | "neutral" | "caution" }> = {
  strong: { label: "Strong evidence", help: "Several posts from different creators, measured against their usual results.", tone: "positive" },
  moderate: { label: "Moderate evidence", help: "Some measured evidence, from fewer posts or creators than we would like.", tone: "neutral" },
  limited: { label: "Limited evidence", help: "Only a little measured evidence. Treat the conclusions as early.", tone: "caution" },
};

export const PATTERN_LABEL: Record<Report["patterns"][number]["kind"], string> = {
  hook: "Opening",
  topic: "Subject",
  angle: "Angle",
  format: "Format",
  structure: "Structure",
  emotion: "Emotion",
  timing: "Timing",
  narrative: "Story",
};

export const AUDIENCE_LABEL: Record<Report["audience"][number]["kind"], string> = {
  frustration: "Frustration",
  question: "Question",
  desire: "What people want",
  objection: "Objection",
  belief: "Belief",
};

/** The evidence groups, in the order they are shown. Low-reach posts are never shown as evidence. */
export const EVIDENCE_GROUPS: readonly { classification: Exclude<Classification, "unqualified">; title: string; description: string }[] = [
  {
    classification: "verified_outlier",
    title: "Breakouts",
    description: "Posts that did far better than their creator's usual results, measured against that creator's recent posts.",
  },
  {
    classification: "high_performer",
    title: "High performers",
    description: "Posts with strong reach for the subject. Not compared with the creator's usual results, so they show what does well, not what beat expectations.",
  },
  {
    classification: "emerging",
    title: "Emerging",
    description: "Recent posts gaining faster than usual. Promising, not yet proven.",
  },
  {
    classification: "discussion",
    title: "Discussion",
    description: "Posts that show what people say and ask. Included for their words, not as examples of success.",
  },
];

/** A plain sentence about how much of the search the report rests on. */
export function evidenceLine(stats: {
  posts_seen: number;
  relevant: number;
  rejected_off_topic: number;
  rejected_integrity: number;
  creators: number;
  breakouts: number;
  high_performers: number;
  emerging: number;
}): string | null {
  // Posts reused from earlier searches are judged without being "seen" again: count what was read.
  const read = Math.max(stats.posts_seen, stats.relevant + stats.rejected_off_topic + stats.rejected_integrity);
  if (read <= 0) return null;
  const parts = [`We read ${count(read, "post")}`];
  if (stats.relevant > 0) parts.push(`${stats.relevant} on the subject`);
  if (stats.creators > 0) parts.push(`from ${count(stats.creators, "creator")}`);
  const classes = [
    stats.breakouts > 0 ? count(stats.breakouts, "breakout") : null,
    stats.high_performers > 0 ? count(stats.high_performers, "high performer") : null,
    stats.emerging > 0 ? `${stats.emerging} emerging` : null,
  ].filter((p): p is string => p !== null);
  const first = parts.join(", ");
  return classes.length > 0 ? `${first}. Among them: ${joinWords(classes)}.` : `${first}.`;
}

export function count(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
}

export function joinWords(parts: readonly string[]): string {
  if (parts.length <= 1) return parts[0] ?? "";
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

/** "in about 5 hours" / "in about 40 minutes" / "very soon", from two instants. */
export function untilWords(target: Date, now: Date): string {
  const minutes = Math.round((target.getTime() - now.getTime()) / 60_000);
  if (minutes <= 1) return "in a minute or so";
  if (minutes < 60) return `in about ${count(minutes, "minute")}`;
  const hours = Math.round(minutes / 60);
  return `in about ${count(hours, "hour")}`;
}

/** The reset sentence that follows an allowance message. */
export function resetSentence(resetsAt: Date, now: Date): string {
  return `That's ${untilWords(resetsAt, now)}.`;
}

/** Shortened for a page title or list row. */
export function shorten(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/** The question as the customer wrote it, without the post link the service appends for "Investigate a post". */
export function questionParts(question: string): { text: string; postUrl: string | null } {
  const lines = question.split("\n");
  const last = lines[lines.length - 1]?.trim() ?? "";
  if (lines.length > 1 && /^https:\/\/x\.com\/[^/\s]+\/status\/\d+$/.test(last)) {
    return { text: lines.slice(0, -1).join("\n").trim(), postUrl: last };
  }
  return { text: question, postUrl: null };
}
