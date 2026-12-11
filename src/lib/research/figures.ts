/**
 * Figure guard — keeps invented statistics out of everything the application writes.
 *
 * The writing model is told not to quote numbers: the reader sees the measured numbers next to
 * every referenced post. Models still slip ("posts like this get 3x more replies", "80% of the
 * top posts…"). This module finds such figures and checks each one against the evidence in hand.
 * A figure with no support is reported; callers ask for one rewrite and then remove the sentences
 * that still carry unsupported figures.
 *
 * What counts as a figure:
 *   - percentages                      "42%", "12.5 percent"
 *   - multipliers                      "3x", "4.5×", "10 times"
 *   - abbreviated magnitudes           "45K", "1.2M", "3 million"
 *   - large plain numbers              "12,400", "250000" (years excepted)
 *   - any number next to a metric word "640 likes", "92 replies"
 *
 * What does not: evidence references ("[P3]"), small counting numbers ("3 hooks", "top 10",
 * "7 days"), clock times, list numbering.
 *
 * Pure and deterministic.
 */
import type { EvidenceItem } from "./types";

export type FigureKind = "percent" | "multiplier" | "amount";

export type Figure = {
  kind: FigureKind;
  /** The text as written, e.g. "1.2M". */
  raw: string;
  /** Numeric value: percent in percentage points, multiplier as a factor, amount as a plain number. */
  value: number;
  /** Rounding grain implied by how it was written ("1.2M" → 100000). */
  grain: number;
  /** Character offset in the text. */
  index: number;
};

const METRIC_WORDS =
  "views?|impressions?|likes?|repl(?:y|ies)|comments?|reposts?|retweets?|quotes?|bookmarks?|saves?|shares?|followers?|subscribers?|engagements?|interactions?|clicks?";

const SCALE: Record<string, number> = { k: 1e3, thousand: 1e3, m: 1e6, mm: 1e6, million: 1e6, b: 1e9, bn: 1e9, billion: 1e9 };

const NUMBER = "\\d{1,3}(?:,\\d{3})+(?:\\.\\d+)?|\\d+(?:\\.\\d+)?";

/** One pass over the text: a number, then whatever unit follows it. */
const FIGURE_RE = new RegExp(
  `(?<![\\w.#/:-])(${NUMBER})` + // 1: the number (not part of a word, version, time, path or id)
    `(?:` +
    `(\\s?%|\\s?percent(?:age points?)?\\b)` + // 2: percent
    `|(\\s?[x×](?![a-z])|\\s?times\\b|-fold\\b)` + // 3: multiplier
    `|(\\s?(?:k|m|mm|b|bn)\\b|\\s(?:thousand|million|billion)\\b)` + // 4: magnitude
    `)?` +
    `(?:\\+)?` +
    `(\\s+(?:${METRIC_WORDS})\\b|\\s+(?:\\w+\\s+)?(?:${METRIC_WORDS})\\b)?`, // 5: metric word within two words
  "gi",
);

function parseNumber(text: string): { value: number; decimals: number } {
  const clean = text.replace(/,/g, "");
  const dot = clean.indexOf(".");
  return { value: Number(clean), decimals: dot === -1 ? 0 : clean.length - dot - 1 };
}

function isReference(text: string, index: number): boolean {
  // "[P3]" / "P12" evidence aliases and "F4" finding aliases.
  const before = text.slice(Math.max(0, index - 2), index);
  return /[PF]$/.test(before) && /(?:^|[^A-Za-z])[PF]$/.test(text.slice(Math.max(0, index - 2), index));
}

function looksLikeYear(value: number, decimals: number, raw: string): boolean {
  return decimals === 0 && !raw.includes(",") && value >= 1990 && value <= 2100;
}

/** Every figure in `text`, in order of appearance. */
export function findFigures(text: string): Figure[] {
  const out: Figure[] = [];
  if (!text) return out;
  FIGURE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = FIGURE_RE.exec(text)) !== null) {
    const [, num, pct, mult, mag, metric] = m;
    const index = m.index + (m[0].length - m[0].trimStart().length);
    if (isReference(text, index)) continue;
    const { value, decimals } = parseNumber(num);
    if (!Number.isFinite(value)) continue;
    const unit = 10 ** -decimals;

    if (pct) {
      out.push({ kind: "percent", raw: (num + pct).trim(), value, grain: unit, index });
      continue;
    }
    if (mult) {
      out.push({ kind: "multiplier", raw: (num + mult).trim(), value, grain: unit, index });
      continue;
    }
    if (mag) {
      const scale = SCALE[mag.trim().toLowerCase()] ?? 1;
      out.push({ kind: "amount", raw: (num + mag).trim(), value: value * scale, grain: unit * scale, index });
      continue;
    }
    if (metric) {
      out.push({ kind: "amount", raw: num, value, grain: unit, index });
      continue;
    }
    // A bare number: only large ones are claims; years and small counting numbers are not.
    if (value >= 1000 && !looksLikeYear(value, decimals, num)) {
      // "12,400" is written to the unit; "250000" may be a rounded figure.
      out.push({ kind: "amount", raw: num, value, grain: unit, index });
    }
  }
  return out;
}

/** Numbers a text may legitimately quote. */
export type FigureSupport = {
  amounts: number[];
  percents: number[];
  multipliers: number[];
};

export function emptySupport(): FigureSupport {
  return { amounts: [], percents: [], multipliers: [] };
}

function push(list: number[], value: number | null | undefined): void {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) list.push(value);
}

/** Numbers that appear in a piece of text someone else wrote (a post, the customer's question). */
export function addTextSupport(support: FigureSupport, text: string | null | undefined): FigureSupport {
  if (!text) return support;
  for (const f of findFigures(text)) {
    if (f.kind === "percent") support.percents.push(f.value);
    else if (f.kind === "multiplier") support.multipliers.push(f.value);
    else support.amounts.push(f.value);
  }
  return support;
}

/**
 * Everything the evidence supports: each post's measured numbers, the calculated facts about it,
 * and any number that appears in the post's own text (so a quoted hook keeps its figures).
 */
export function supportFromEvidence(evidence: readonly EvidenceItem[], support: FigureSupport = emptySupport()): FigureSupport {
  for (const e of evidence) {
    push(support.amounts, e.metrics.views);
    push(support.amounts, e.metrics.likes);
    push(support.amounts, e.metrics.replies);
    push(support.amounts, e.metrics.reposts);
    push(support.amounts, e.metrics.quotes);
    push(support.amounts, e.metrics.bookmarks);
    push(support.amounts, e.followers);
    push(support.amounts, e.facts.baseline_median_views);
    push(support.amounts, e.facts.observed_velocity);
    const interactions = [e.metrics.likes, e.metrics.replies, e.metrics.reposts, e.metrics.quotes, e.metrics.bookmarks].filter(
      (v): v is number => typeof v === "number",
    );
    if (interactions.length > 0) push(support.amounts, interactions.reduce((a, b) => a + b, 0));

    push(support.multipliers, e.facts.outlier_ratio);
    push(support.multipliers, e.facts.follower_reach);

    if (typeof e.facts.engagement_rate === "number") push(support.percents, e.facts.engagement_rate * 100);
    if (typeof e.facts.follower_reach === "number") push(support.percents, e.facts.follower_reach * 100);
    if (typeof e.facts.niche_percentile === "number") {
      push(support.percents, e.facts.niche_percentile * 100);
      push(support.percents, (1 - e.facts.niche_percentile) * 100);
    }
    addTextSupport(support, e.text);
  }
  return support;
}

/** Facts computed by code (for example a creator report's measured statistics). */
export function addStatsSupport(support: FigureSupport, stats: Record<string, number | string | null | undefined>): FigureSupport {
  for (const [key, value] of Object.entries(stats)) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) continue;
    if (/rate|share|percent|pct/i.test(key)) {
      support.percents.push(value <= 1 ? value * 100 : value);
      continue;
    }
    if (/ratio|multiple|reach$/i.test(key)) support.multipliers.push(value);
    support.amounts.push(value);
  }
  return support;
}

/** How far a written figure may sit from a measured one and still be "the same number, rounded". */
const RELATIVE_TOLERANCE = 0.06;

function matches(figure: Figure, candidates: readonly number[]): boolean {
  // Half the rounding grain ("9K" covers 8,500–9,500) or a small relative margin, whichever is wider.
  const slack = Math.max(figure.grain / 2, Math.abs(figure.value) * RELATIVE_TOLERANCE) + 1e-9;
  for (const c of candidates) if (Math.abs(c - figure.value) <= slack) return true;
  return false;
}

export function isSupported(figure: Figure, support: FigureSupport): boolean {
  switch (figure.kind) {
    case "percent":
      return matches(figure, support.percents);
    case "multiplier":
      return matches(figure, support.multipliers);
    default:
      return matches(figure, support.amounts);
  }
}

export type FigureCheck = {
  ok: boolean;
  figures: number;
  unsupported: Figure[];
};

export function checkFigures(text: string, support: FigureSupport): FigureCheck {
  const figures = findFigures(text);
  const unsupported = figures.filter((f) => !isSupported(f, support));
  return { ok: unsupported.length === 0, figures: figures.length, unsupported };
}

/** Split into sentences without breaking decimals ("4.5×") or references. Paragraph breaks are kept. */
function splitSentences(paragraph: string): string[] {
  const parts: string[] = [];
  let start = 0;
  const re = /[.!?]+["'”’)\]]*\s+(?=["'“‘(\[]?[A-Z0-9])/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(paragraph)) !== null) {
    const end = m.index + m[0].length;
    parts.push(paragraph.slice(start, end));
    start = end;
  }
  if (start < paragraph.length) parts.push(paragraph.slice(start));
  return parts;
}

/**
 * Remove every sentence that carries an unsupported figure.
 * Returns the cleaned text (possibly empty) and how many sentences were removed.
 */
export function removeUnsupported(text: string, support: FigureSupport): { text: string; removed: number } {
  if (!text) return { text, removed: 0 };
  let removed = 0;
  const paragraphs = text.split(/\n/).map((paragraph) => {
    if (paragraph.trim() === "") return paragraph;
    const kept: string[] = [];
    for (const sentence of splitSentences(paragraph)) {
      if (checkFigures(sentence, support).ok) kept.push(sentence);
      else removed++;
    }
    return kept.join("").trimEnd();
  });
  if (removed === 0) return { text, removed: 0 };
  const cleaned = paragraphs
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { text: cleaned, removed };
}

/** A one-line instruction for a rewrite request, naming the figures that have no support. */
export function describeUnsupported(unsupported: readonly Figure[]): string {
  const unique = [...new Set(unsupported.map((f) => f.raw))].slice(0, 12);
  return `These figures are not in the evidence and must not appear: ${unique.join(", ")}. Describe what the posts show without quoting numbers.`;
}

/**
 * Guard a set of named text fields at once.
 * `fields` maps a label to its text; the result says which fields carry unsupported figures.
 */
export function checkFields(fields: Record<string, string | null | undefined>, support: FigureSupport): { ok: boolean; unsupported: Figure[]; fields: string[] } {
  const unsupported: Figure[] = [];
  const bad: string[] = [];
  for (const [name, value] of Object.entries(fields)) {
    if (!value) continue;
    const check = checkFigures(value, support);
    if (!check.ok) {
      bad.push(name);
      unsupported.push(...check.unsupported);
    }
  }
  return { ok: bad.length === 0, unsupported, fields: bad };
}
