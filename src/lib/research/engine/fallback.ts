/**
 * Reports written by code, with no writing model involved.
 *
 * Used when there is nothing on-topic to write about, when the written analysis could not be
 * completed, and when enforcement left a report without an answer or without anything that cites
 * a post. The customer always gets an honest headline, what we found (proven examples first, then
 * early signals labelled as such, then discussion labelled as audience insight), what we tried and
 * what to ask next.
 *
 * Also home to the plain-language caveats the engine attaches to every report, so that every
 * customer-facing sentence written by code lives in one place and is checked by one unit test.
 *
 * Pure: no I/O.
 */
import { CLASSIFICATION_LABEL } from "@/lib/intel/types";
import { checkFigures, emptySupport, type FigureSupport } from "../figures";
import type { Brief, EvidenceItem, Report, ResearchMode } from "../types";

/* ------------------------------------------------------------------------------------------------
 * Fixed sentences
 * ---------------------------------------------------------------------------------------------- */

export const NO_EVIDENCE_HEADLINE = "We didn't find posts on this that we can stand behind yet";

export const WRITING_INCOMPLETE =
  "The written analysis could not be completed, so this summary was put together directly from the posts we found.";

export const SAMPLES_NOTE = "Searches of X return samples of posts, not complete counts, so a post missing here may still exist.";

export const NOT_A_TREND = "One creator's result is not a trend";

/** Replaces a text that lost every sentence to the figure check. */
export const CODE_SENTENCE = {
  detail: "The posts referenced here show this; their measured numbers are listed with each post.",
  observed: "The posts referenced here show this pattern; their measured numbers are listed with each post.",
  interpretation: "Why this works is our reading of the posts, not a measured fact.",
  description: "Several creators posted about this recently; the posts are listed with their numbers.",
  why: "The posts referenced here are the evidence for this idea.",
  creator: "Posted one or more of the strongest posts we found on this subject.",
  rationale: "These drafts build on the posts listed below; the wording is new.",
} as const;

/* ------------------------------------------------------------------------------------------------
 * Small text helpers
 * ---------------------------------------------------------------------------------------------- */

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Cut at a word boundary, adding an ellipsis when something was cut. */
export function clip(text: string, max: number): string {
  const clean = oneLine(text);
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, Math.max(1, max - 1));
  const space = cut.lastIndexOf(" ");
  const base = space > max * 0.6 ? cut.slice(0, space) : cut;
  return `${base.replace(/[\s,;:.-]+$/, "")}…`;
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}

function list(items: readonly string[]): string {
  if (items.length <= 1) return items.join("");
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/** The subject in a customer's words: the planner's topic name, else a shortened question. */
export function subjectOf(brief: Pick<Brief, "topic"> | null, question: string): string {
  const name = brief?.topic.name?.trim();
  if (name) return name;
  const firstLine = question.split("\n")[0] ?? question;
  const words = oneLine(firstLine.replace(/https?:\/\/\S+/g, "")).replace(/[?!.]+$/, "");
  return clip(words || "this subject", 60);
}

/* ------------------------------------------------------------------------------------------------
 * Caveats written by code
 * ---------------------------------------------------------------------------------------------- */

export type CaveatInput = {
  mode: ResearchMode;
  /** Proven examples among all usable posts. */
  proven: number;
  targetExamples: number;
  /** Posts with meaningful reach whose creator could not be compared with their usual results. */
  awaitingComparison: number;
  /** Relevant posts whose view counts were not visible. */
  withoutNumbers: number;
  sufficient: boolean;
  /** strategy.stopReason */
  stopReason: string | null;
  /** strategy.lastDecision.gaps (written by code). */
  gaps: readonly string[];
};

const STOP_SENTENCE: Record<string, string | null> = {
  round_limit: "We stopped after the number of search rounds this depth allows.",
  collection_ceiling: "We stopped after reviewing as many posts as this depth allows.",
  diminishing_returns: "We stopped when new searches stopped turning up new posts.",
  time_limit: "We stopped searching when the time set aside for this research ran out.",
  refine_failed: "A further round of searching could not be planned, so this report covers what we had by then.",
  relevance_unavailable: "Some posts could not be checked for relevance in time, so they were left out.",
  no_new_approach: "We ran out of new ways to search this subject, so this report covers what we found.",
  targets_not_met: null,
};

/** The sentence for why searching stopped early; null when there is nothing to say. */
export function stopSentence(stopReason: string | null): string | null {
  if (!stopReason) return null;
  if (stopReason in STOP_SENTENCE) return STOP_SENTENCE[stopReason];
  // Anything else is a free-text note from the search strategist: never shown as written.
  return "We stopped searching once further rounds looked unlikely to add much.";
}

/** Honest statements about the evidence, written by code and passed to the writer and the report. */
export function codeCaveats(input: CaveatInput): string[] {
  const out: string[] = [];
  const provenMatters = input.mode !== "audience_voice" && input.mode !== "post_investigation";
  if (provenMatters && input.proven < input.targetExamples) {
    out.push(
      input.proven === 0
        ? "We found no proven examples (Breakout or High performer) on this yet, so nothing here is proof of what performs."
        : `We found ${input.proven} proven ${plural(input.proven, "example", "examples")} (Breakout or High performer), fewer than the ${input.targetExamples} we aim for, so treat the patterns as indicative.`,
    );
  }
  if (input.awaitingComparison > 0) {
    const n = input.awaitingComparison;
    out.push(
      `${n} promising ${plural(n, "post", "posts")} could not be compared with ${plural(n, "its creator's", "their creators'")} usual results, so ${plural(n, "it is", "they are")} not counted as proven.`,
    );
  }
  if (input.withoutNumbers > 0) {
    const n = input.withoutNumbers;
    out.push(`${n} relevant ${plural(n, "post", "posts")} had no visible view counts, so ${plural(n, "it is", "they are")} used as context only.`);
  }
  out.push(SAMPLES_NOTE);
  if (!input.sufficient) {
    const stop = stopSentence(input.stopReason);
    if (stop) out.push(stop);
    const proofCaveat = out.some((c) => c.includes("proven example"));
    for (const gap of input.gaps.slice(0, 3)) {
      if (proofCaveat && /proven/i.test(gap)) continue;
      out.push(oneLine(gap));
    }
  }
  return dedupe(out);
}

function dedupe(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const key = item.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

/* ------------------------------------------------------------------------------------------------
 * What was set aside
 * ---------------------------------------------------------------------------------------------- */

export type SetAside = {
  /** Judged to be about something else. */
  offTopic: number;
  /** The kinds of other subject they were about (the judge's short labels). */
  offTopicKinds: string[];
  /** Too little reach to tell us anything. */
  lowReach: number;
  /** No text to judge. */
  noText: number;
  /** No longer available. */
  unavailable: number;
  /** Judged only loosely related. */
  looselyRelated: number;
};

/** The structural minimum of a run_posts row this summary needs. */
export type JudgedPost = {
  role: string | null;
  rejectReason: string | null;
  relevance: number | null;
  classification: string | null;
};

const OFF_TOPIC = "off_topic";

/** Count why posts were set aside, from the run's judgements. */
export function summarizeSetAside(posts: readonly JudgedPost[], minRelevance: number): SetAside {
  const out: SetAside = { offTopic: 0, offTopicKinds: [], lowReach: 0, noText: 0, unavailable: 0, looselyRelated: 0 };
  const kinds = new Map<string, number>();
  for (const p of posts) {
    const reason = p.rejectReason ?? "";
    if (reason === OFF_TOPIC || reason.startsWith(`${OFF_TOPIC}:`)) {
      out.offTopic++;
      const kind = cleanKind(reason.slice(OFF_TOPIC.length + 1));
      if (kind) kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
      continue;
    }
    if (reason === "no_text") {
      out.noText++;
      continue;
    }
    if (reason === "unavailable" || reason === "confirm_mismatch") {
      out.unavailable++;
      continue;
    }
    if (reason === "low_reach" || p.classification === "unqualified") {
      out.lowReach++;
      continue;
    }
    if (p.role !== "rejected" && p.relevance !== null && p.relevance < minRelevance) out.looselyRelated++;
  }
  out.offTopicKinds = [...kinds.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 3)
    .map(([kind]) => kind);
  return out;
}

/** A judge's off-topic label, made safe to show: a few plain words or nothing. */
function cleanKind(raw: string): string | null {
  const text = raw.replace(/[^\p{L}\p{N}\s'-]/gu, " ").replace(/\s+/g, " ").trim().toLowerCase();
  if (!text || text === "unrelated" || text.length > 40) return null;
  return text;
}

function setAsideSentences(s: SetAside): string[] {
  const out: string[] = [];
  if (s.offTopic > 0) {
    const kinds = s.offTopicKinds.length > 0 ? ` (for example ${list(s.offTopicKinds)})` : "";
    out.push(`${s.offTopic} ${plural(s.offTopic, "post was", "posts were")} about something else${kinds}.`);
  }
  if (s.looselyRelated > 0) out.push(`${s.looselyRelated} ${plural(s.looselyRelated, "post was", "posts were")} only loosely related to the question.`);
  if (s.lowReach > 0) out.push(`${s.lowReach} ${plural(s.lowReach, "post", "posts")} had too little reach to tell us anything.`);
  if (s.noText > 0) out.push(`${s.noText} ${plural(s.noText, "post", "posts")} had no text we could read.`);
  if (s.unavailable > 0) out.push(`${s.unavailable} ${plural(s.unavailable, "post", "posts")} could not be confirmed or were no longer available.`);
  return out;
}

/* ------------------------------------------------------------------------------------------------
 * No on-topic evidence at all
 * ---------------------------------------------------------------------------------------------- */

export type NoEvidenceInput = {
  question: string;
  brief: Brief | null;
  /** Customer-readable purposes of the search angles that ran. */
  attempts: readonly string[];
  setAside: SetAside;
  /** Extra limitations written by code (stop reason, gaps). */
  limitations: readonly string[];
  window: { from: string; to: string };
  now: Date;
  /** Numbers a sentence may quote (the customer's own question); defaults to none. */
  support?: FigureSupport;
};

/** Next questions that the product can answer even when this one turned up nothing. */
export function nextQuestions(brief: Brief | null, question: string): string[] {
  const subject = subjectOf(brief, question);
  const out: string[] = [];
  const days = brief?.window_days ?? 30;
  if (days < 90) out.push(`What has worked for ${subject} over the last 90 days?`);
  out.push(`What are people asking about ${subject}?`);
  out.push(`Which accounts post most consistently about ${subject}?`);
  return out.slice(0, 3).map((q) => clip(q, 200));
}

/** The complete report for a run that found nothing on-topic to stand behind. No writing model. */
export function noEvidenceReport(input: NoEvidenceInput): Report {
  const subject = subjectOf(input.brief, input.question);
  const support = input.support ?? emptySupport();
  const attempts = input.attempts
    .map((a) => clip(a, 160).replace(/[.;]+$/, ""))
    .filter((a) => a.length > 0 && checkFigures(a, support).ok);
  const uniqueAttempts = [...new Set(attempts)].slice(0, 6);

  const paragraphs: string[] = [];
  paragraphs.push(
    `We searched X for posts on ${subject} between ${input.window.from} and ${input.window.to}, but did not find on-topic posts with enough evidence behind them to build a report on.`,
  );
  if (uniqueAttempts.length > 0) paragraphs.push(`What we tried: ${uniqueAttempts.join("; ")}.`);
  const aside = setAsideSentences(input.setAside);
  paragraphs.push(aside.length > 0 ? `What we set aside: ${aside.join(" ")}` : "The searches returned no posts we could use.");
  paragraphs.push("You could try a wider time window, a broader subject, or one of the questions below.");

  const limitations = dedupe([SAMPLES_NOTE, ...input.limitations]).map((l) => clip(l, 240));
  return {
    version: 1,
    headline: NO_EVIDENCE_HEADLINE,
    answer: paragraphs.join("\n\n"),
    confidence: "limited",
    key_findings: [],
    patterns: [],
    trends: [],
    audience: [],
    debates: [],
    opportunities: [],
    creators: [],
    limitations,
    followups: nextQuestions(input.brief, input.question),
    evidence: [],
    window: input.window,
    generated_at: input.now.toISOString(),
  };
}

/* ------------------------------------------------------------------------------------------------
 * A report from the evidence alone
 * ---------------------------------------------------------------------------------------------- */

export type EvidenceSummaryInput = {
  question: string;
  brief: Brief | null;
  mode: ResearchMode;
  /** The picked evidence, aliased. */
  evidence: readonly EvidenceItem[];
  /** The post the customer asked about, when there is one. */
  investigatedAlias: string | null;
};

export type EvidenceSummaryParts = Pick<Report, "headline" | "answer" | "key_findings" | "creators">;

const MAX_EXAMPLES = 5;
const MAX_EMERGING = 3;
const MAX_DISCUSSION = 3;

function snippet(text: string): string {
  return clip(text.replace(/https?:\/\/\S+/g, "").trim(), 110);
}

function line(item: EvidenceItem): string {
  const label = CLASSIFICATION_LABEL[item.classification];
  const quote = snippet(item.text);
  const said = quote ? ` “${quote}”` : "";
  const performance = oneLine(item.performance);
  return `[${item.alias}] @${item.handle} (${label}):${said} ${performance}`.trim();
}

/**
 * Headline, answer and key findings written from the posts themselves: proven examples first,
 * then early signals labelled as not yet proven, then discussion labelled as audience insight.
 */
export function summaryFromEvidence(input: EvidenceSummaryInput): EvidenceSummaryParts {
  const subject = subjectOf(input.brief, input.question);
  const investigated = input.investigatedAlias ? (input.evidence.find((e) => e.alias === input.investigatedAlias) ?? null) : null;
  const rest = input.evidence.filter((e) => e !== investigated);
  const examples = rest.filter((e) => e.role === "example").slice(0, MAX_EXAMPLES);
  const emerging = rest.filter((e) => e.role === "emerging").slice(0, MAX_EMERGING);
  const discussion = rest.filter((e) => e.role === "discussion" && e.classification !== "unqualified").slice(0, MAX_DISCUSSION);

  let headline: string;
  if (investigated) headline = `How the post you asked about performed (${CLASSIFICATION_LABEL[investigated.classification]})`;
  else if (examples.length > 0) headline = `We found ${examples.length} proven ${plural(examples.length, "example", "examples")} on ${subject}`;
  else if (emerging.length > 0) headline = `Early signals on ${subject}, but no proven examples yet`;
  else headline = `What people are saying about ${subject}, with no proven examples yet`;

  const paragraphs: string[] = [];
  if (investigated) {
    paragraphs.push(`The post you asked about: ${line(investigated)}`);
    if (investigated.role !== "example") {
      paragraphs.push(
        investigated.classification === "unqualified"
          ? "It had too little reach for us to treat it as an example of what performs."
          : "It is not counted as a proven example of what performs.",
      );
    }
  }
  if (examples.length > 0) {
    paragraphs.push("Proven examples (Breakout or High performer):");
    for (const e of examples) paragraphs.push(line(e));
  } else if (!investigated) {
    paragraphs.push(`We found no proven examples (Breakout or High performer) on ${subject} in this search.`);
  }
  if (emerging.length > 0) {
    paragraphs.push("Early signals (Emerging: promising, but not yet proven):");
    for (const e of emerging) paragraphs.push(line(e));
  }
  if (discussion.length > 0) {
    paragraphs.push("What people are saying (Discussion: useful for understanding the audience, not proof of what performs):");
    for (const e of discussion) paragraphs.push(line(e));
  }

  const keyFindings: Report["key_findings"] = [];
  if (investigated) {
    keyFindings.push({
      title: clip(`The post you asked about is classed ${CLASSIFICATION_LABEL[investigated.classification]}`, 140),
      detail: oneLine(investigated.performance) || CODE_SENTENCE.detail,
      evidence: [investigated.alias],
    });
  }
  if (examples.length > 0) {
    keyFindings.push({
      title: clip(`Proven examples on ${subject}`, 140),
      detail: `These posts did clearly better than their creators usually do, or reached far beyond what is normal for this subject ${refs(examples)}.`,
      evidence: examples.map((e) => e.alias),
    });
  }
  if (emerging.length > 0) {
    keyFindings.push({
      title: clip(`Early signals on ${subject}, not yet proven`, 140),
      detail: `These recent posts are gaining quickly, but it is too early to call them proven ${refs(emerging)}.`,
      evidence: emerging.map((e) => e.alias),
    });
  }
  if (input.mode === "audience_voice" && discussion.length > 0) {
    keyFindings.push({
      title: clip(`What people are saying about ${subject}`, 140),
      detail: `These posts show what the audience asks and argues about; they are not examples of what performs ${refs(discussion)}.`,
      evidence: discussion.map((e) => e.alias),
    });
  }

  const creators: Report["creators"] = [];
  const seen = new Set<string>();
  for (const e of examples) {
    const key = e.handle.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const theirs = examples.filter((x) => x.handle.toLowerCase() === key);
    creators.push({
      handle: e.handle,
      why: `Posted ${theirs.length === 1 ? "one of the proven examples" : "several of the proven examples"} we found on ${subject} ${refs(theirs)}.`,
      evidence: theirs.map((x) => x.alias).slice(0, 12),
    });
  }

  return { headline: clip(headline, 160), answer: paragraphs.join("\n\n"), key_findings: keyFindings, creators };
}

function refs(items: readonly EvidenceItem[]): string {
  return `[${items
    .slice(0, 12)
    .map((e) => e.alias)
    .join(", ")}]`;
}

export type CodeReportInput = EvidenceSummaryInput & {
  confidence: Report["confidence"];
  limitations: readonly string[];
  window: { from: string; to: string };
  now: Date;
};

/** The whole report written from the evidence, for when the written analysis is not available. */
export function codeReport(input: CodeReportInput): Report {
  const parts = summaryFromEvidence(input);
  return {
    version: 1,
    headline: parts.headline,
    answer: parts.answer,
    confidence: input.confidence,
    key_findings: parts.key_findings,
    patterns: [],
    trends: [],
    audience: [],
    debates: [],
    opportunities: [],
    creators: parts.creators,
    limitations: dedupe([...input.limitations, WRITING_INCOMPLETE]).map((l) => clip(l, 240)),
    followups: nextQuestions(input.brief, input.question),
    evidence: [...input.evidence],
    window: input.window,
    generated_at: input.now.toISOString(),
  };
}
