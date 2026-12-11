import "server-only";
import { LENS_FINDING_KINDS, LENS_WINDOW_DAYS } from "@/lib/agents/lens-map";
import type { LibraryTopic } from "@/lib/corpus/types";
import { listFindings, type FindingDraft } from "@/lib/feed/store";
import type { Finding, FindingBody, FindingKind } from "@/lib/feed/types";
import { checkOriginality } from "@/lib/intel/originality";
import { isProvenExample } from "@/lib/intel/qualify";
import type { TrendVerdict } from "@/lib/intel/trend";
import { cleanText } from "@/lib/intel/validate";
import { evidenceRole, loadTopicEvidence, type EvidenceRow } from "@/lib/research/evidence";
import { addTextSupport, emptySupport, removeUnsupported, supportFromEvidence, type FigureSupport } from "@/lib/research/figures";
import type { EvidenceItem } from "@/lib/research/types";
import type { Policy } from "@/lib/settings/policy";
import { analyseLens, type CallContext, type LensDraft, type LensKey } from "@/lib/xai";

/**
 * What every research lens shares: the evidence it reads, the minimum evidence it needs before it
 * spends anything, the rules that decide a finding's evidence level and score, and the guards
 * every piece of model-written text passes before it can reach the dashboard.
 *
 * The division of labour is strict. The model only groups posts and words things; this code
 * decides which posts may be used, how many independent creators stand behind a finding, whether
 * it is a signal or demonstrated, its score, and which of its words survive. Every decision
 * function here is pure (no I/O, no clock) and unit-tested; the few I/O helpers at the bottom
 * only read evidence and current findings and call the model.
 */

/* ------------------------------------------------------------------------------------------------
 * Contracts
 * ---------------------------------------------------------------------------------------------- */

export type LensContext = {
  topic: LibraryTopic;
  /** The sweep (research run) this pass belongs to, if any. */
  runId: string | null;
  /** The live operator policy. */
  policy: Policy;
  now: Date;
  /** Attribution for every provider call this pass makes. */
  call: CallContext;
  signal?: AbortSignal;
  /** Told the cost of every provider call as soon as it is known, so a pass that fails later still accounts for it. */
  onCost?: (usd: number) => void;
};

export type LensOutcome = {
  drafts: FindingDraft[];
  /** Posts the lens had to work with (after its own filters). */
  evidenceCount: number;
  costUsd: number;
  /** Plain-words note for the operator: why nothing was written, what was skipped. */
  note: string | null;
};

export type EvidenceLevel = FindingDraft["evidenceLevel"];

/* ------------------------------------------------------------------------------------------------
 * Limits
 * ---------------------------------------------------------------------------------------------- */

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** Posts considered from the library per pass (strongest first). */
export const EVIDENCE_LIMIT = 200;
/** Evidence items put in front of the model in one call. */
export const MODEL_EVIDENCE_MAX = 24;
/** Evidence frozen into one finding. */
export const FINDING_EVIDENCE_MAX = 8;
export const TITLE_MAX = 110;
export const SUMMARY_MAX = 280;
/** Body fields (descriptions, insights, why …). */
export const FIELD_MAX = 600;
/** Short body fields (format, audience, positions …). */
export const SHORT_FIELD_MAX = 200;
export const STANDOUTS_PER_PASS = 6;
export const STANDOUTS_PER_CREATOR = 2;
export const CREATORS_PER_PASS = 5;
/** Post analyses requested in one call (the operation's own limit). */
export const ANALYSES_PER_PASS = 25;
/** Findings an opportunity may build on: confirmed within this many days. */
export const FRESH_FINDING_DAYS = 10;
/** "Top tenth of the niche": the share of on-topic posts a flagged standout must out-reach. */
export const TOP_TENTH = 0.9;
/** A proven post younger than this (or the emerging window, if longer) counts as momentum. */
export const YOUNG_PROVEN_HOURS = 72;

/* ------------------------------------------------------------------------------------------------
 * Small helpers over evidence rows and items
 * ---------------------------------------------------------------------------------------------- */

export function roleOf(row: EvidenceRow): EvidenceItem["role"] {
  return evidenceRole(row.assessment);
}

/** Breakout, or a high performer that is not normal for its account. */
export function isProven(row: EvidenceRow): boolean {
  return isProvenExample(row.post.assessment);
}

export function isProvenOrEmerging(row: EvidenceRow): boolean {
  return isProven(row) || row.assessment.classification === "emerging";
}

export function distinctCreators(rows: readonly Pick<EvidenceRow, "creatorKey">[]): number {
  return new Set(rows.map((r) => r.creatorKey)).size;
}

/** Distinct accounts behind a set of evidence items (by handle, case-insensitive). */
export function distinctHandles(items: readonly Pick<EvidenceItem, "handle">[]): number {
  return new Set(items.map((i) => i.handle.toLowerCase())).size;
}

function count(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/** Interactions actually observed on a post (likes, replies, reposts, quotes, bookmarks). */
export function interactionsOf(row: EvidenceRow): number {
  const m = row.post.metrics;
  return count(m.likes) + count(m.replies) + count(m.reposts) + count(m.quotes) + count(m.bookmarks);
}

/** True when replies or quotes were observed — people answering back, not just applauding. */
export function drawsResponses(row: EvidenceRow): boolean {
  return count(row.post.metrics.replies) > 0 || count(row.post.metrics.quotes) > 0;
}

function hoursSince(date: Date, now: Date): number {
  return (now.getTime() - date.getTime()) / HOUR_MS;
}

/* ------------------------------------------------------------------------------------------------
 * Evidence pools and minimum evidence (no provider call when a gate is not met)
 * ---------------------------------------------------------------------------------------------- */

export type Gate = { ok: boolean; note: string | null };

const PASS: Gate = { ok: true, note: null };

function gate(ok: boolean, note: string): Gate {
  return ok ? PASS : { ok: false, note };
}

/**
 * Standout candidates: proven examples only, strongest first, at most `perCreator` from one
 * creator and `max` in all. A post flagged "normal for this account" or "large account, not yet
 * compared with its usual results" is left out unless it also out-reaches the top tenth of the
 * niche (defensive: such posts are not proven by the shared rules in the first place).
 */
export function selectStandouts(rows: readonly EvidenceRow[], opts: { perCreator?: number; max?: number } = {}): EvidenceRow[] {
  const perCreator = opts.perCreator ?? STANDOUTS_PER_CREATOR;
  const max = opts.max ?? STANDOUTS_PER_PASS;
  const candidates = rows.filter((row) => {
    if (!isProven(row)) return false;
    const flags = row.post.assessment.flags;
    if (flags.typicalForAccount || flags.largeAccountUnverified) {
      const pct = row.post.assessment.facts.nichePercentile;
      return typeof pct === "number" && pct >= TOP_TENTH;
    }
    return true;
  });
  const ranked = [...candidates].sort((a, b) => weight(b) - weight(a) || a.id.localeCompare(b.id));
  const used = new Map<string, number>();
  const out: EvidenceRow[] = [];
  for (const row of ranked) {
    if (out.length >= max) break;
    const n = used.get(row.creatorKey) ?? 0;
    if (n >= perCreator) continue;
    used.set(row.creatorKey, n + 1);
    out.push(row);
  }
  return out;
}

function weight(row: EvidenceRow): number {
  const rel = row.relevance === null ? 0.7 : Math.min(Math.max(row.relevance, 0), 1);
  return row.assessment.score * (0.5 + 0.5 * rel);
}

export function standoutsGate(candidates: readonly EvidenceRow[]): Gate {
  return gate(candidates.length >= 1, "No proven post on this subject in the window.");
}

/** Momentum material: early signals, and proven posts that are still young. */
export function momentumPool(rows: readonly EvidenceRow[], policy: Policy, now: Date): EvidenceRow[] {
  const youngHours = Math.max(policy.qualification.emergingMaxAgeHours, YOUNG_PROVEN_HOURS);
  return rows.filter((row) => row.assessment.classification === "emerging" || (isProven(row) && hoursSince(row.post.postedAt, now) <= youngHours));
}

export function momentumGate(pool: readonly EvidenceRow[]): Gate {
  return gate(pool.length >= 3 && distinctCreators(pool) >= 2, "Fewer than 3 rising posts from at least 2 creators.");
}

/** Audience material: any on-topic post with real interactions, including ordinary discussion. */
export function voicesPool(rows: readonly EvidenceRow[]): EvidenceRow[] {
  return rows.filter((row) => interactionsOf(row) > 0);
}

export function voicesGate(pool: readonly EvidenceRow[]): Gate {
  return gate(pool.length >= 4 && distinctCreators(pool) >= 3, "Fewer than 4 posts with interactions from at least 3 accounts.");
}

/** Debate material: on-topic posts that drew replies or quotes. */
export function debatesPool(rows: readonly EvidenceRow[]): EvidenceRow[] {
  return rows.filter(drawsResponses);
}

export function debatesGate(pool: readonly EvidenceRow[]): Gate {
  return gate(pool.length >= 4 && distinctCreators(pool) >= 3, "Fewer than 4 posts drawing replies or quotes from at least 3 accounts.");
}

/** Pattern material: proven examples only. */
export function patternsPool(rows: readonly EvidenceRow[]): EvidenceRow[] {
  return rows.filter(isProven);
}

export function patternsGate(pool: readonly EvidenceRow[], policy: Policy): Gate {
  const minCreators = Math.max(1, policy.sources.patternMinCreators);
  return gate(pool.length >= 4 && distinctCreators(pool) >= minCreators, `Fewer than 4 proven posts from at least ${minCreators} creators.`);
}

/** Opportunity material: proven and emerging posts. */
export function opportunitiesPool(rows: readonly EvidenceRow[]): EvidenceRow[] {
  return rows.filter(isProvenOrEmerging);
}

export function opportunitiesGate(freshFindings: number, pool: readonly EvidenceRow[]): Gate {
  if (freshFindings < 2) return { ok: false, note: "Fewer than 2 fresh findings to build on." };
  return gate(pool.length >= 2, "Fewer than 2 proven or emerging posts to build on.");
}

export type CreatorPick = {
  creatorKey: string;
  handle: string;
  /** Breakouts on this subject in the window. */
  breakouts: number;
  /** Breakouts measured against a reliable account history. */
  reliableBreakouts: number;
  /** Proven posts that are not normal for the account (breakouts included). */
  strong: number;
  rows: EvidenceRow[];
};

/**
 * Creators worth watching on this subject: at least one Breakout, or two proven posts that are not
 * normal for the account. A large account qualifies only on account-relative evidence (a Breakout,
 * or strong posts measured clearly above its own usual results) — big reach alone never counts.
 */
export function selectCreators(rows: readonly EvidenceRow[], policy: Policy, max = CREATORS_PER_PASS): CreatorPick[] {
  const rules = policy.qualification;
  const groups = new Map<string, EvidenceRow[]>();
  for (const row of rows) {
    if (!isProven(row)) continue;
    const list = groups.get(row.creatorKey) ?? [];
    list.push(row);
    groups.set(row.creatorKey, list);
  }
  const picks: CreatorPick[] = [];
  for (const [creatorKey, list] of groups) {
    const breakoutRows = list.filter((r) => r.assessment.classification === "verified_outlier");
    const strongRows = list.filter((r) => !r.post.assessment.flags.typicalForAccount && !r.post.assessment.flags.belowAccountUsual);
    const followers = Math.max(...list.map((r) => count(r.post.followers)));
    const large = followers >= rules.largeAccountFollowers;
    let qualifies = breakoutRows.length >= 1 || strongRows.length >= 2;
    if (qualifies && large && breakoutRows.length === 0) {
      const aboveUsual = strongRows.filter((r) => {
        const ratio = r.post.assessment.facts.outlierRatio;
        return typeof ratio === "number" && ratio >= rules.typicalMaxRatio;
      });
      qualifies = aboveUsual.length >= 2;
    }
    if (!qualifies) continue;
    const ordered = [...list].sort((a, b) => weight(b) - weight(a) || a.id.localeCompare(b.id));
    picks.push({
      creatorKey,
      handle: ordered[0].post.handle,
      breakouts: breakoutRows.length,
      reliableBreakouts: breakoutRows.filter((r) => r.post.assessment.facts.baselineReliability === "reliable").length,
      strong: strongRows.length,
      rows: ordered,
    });
  }
  picks.sort(
    (a, b) => b.breakouts - a.breakouts || b.strong - a.strong || weight(b.rows[0]) - weight(a.rows[0]) || a.creatorKey.localeCompare(b.creatorKey),
  );
  return picks.slice(0, Math.max(0, max));
}

export function creatorsGate(picks: readonly CreatorPick[]): Gate {
  return gate(picks.length >= 1, "No creator with a Breakout or two strong posts on this subject.");
}

/* ------------------------------------------------------------------------------------------------
 * Evidence level, finding kind, score
 * ---------------------------------------------------------------------------------------------- */

/** A standout is demonstrated when it is a Breakout on a reliable baseline, or was confirmed on a second check. */
export function standoutLevel(item: Pick<EvidenceItem, "role" | "classification" | "facts" | "evidence_kind">): EvidenceLevel {
  if (item.role !== "example") return "signal";
  const breakout = item.classification === "verified_outlier" && item.facts.baseline_reliability === "reliable";
  return breakout || item.evidence_kind === "corroborated" ? "demonstrated" : "signal";
}

/** Momentum: "isolated" themes are dropped; a signal is an emerging subject, measured growth is a trend. */
export function momentumFinding(verdict: Pick<TrendVerdict, "status">): { kind: "emerging_topic" | "trend"; level: EvidenceLevel } | null {
  if (verdict.status === "demonstrated_growth") return { kind: "trend", level: "demonstrated" };
  if (verdict.status === "emerging_signal") return { kind: "emerging_topic", level: "signal" };
  return null;
}

/** A pattern needs `patternMinCreators` creators to exist; one more creator and 4 proven posts make it demonstrated. */
export function patternLevel(provenCreators: number, provenPosts: number, policy: Policy): EvidenceLevel | null {
  const min = Math.max(1, policy.sources.patternMinCreators);
  if (provenCreators < min) return null;
  return provenCreators >= min + 1 && provenPosts >= 4 ? "demonstrated" : "signal";
}

/** Audience voices and debates: demonstrated when at least 4 different accounts say it. */
export function audienceLevel(accounts: number): EvidenceLevel {
  return accounts >= 4 ? "demonstrated" : "signal";
}

/** Creators: demonstrated with at least two Breakouts on a reliable baseline. */
export function creatorLevel(reliableBreakouts: number): EvidenceLevel {
  return reliableBreakouts >= 2 ? "demonstrated" : "signal";
}

/**
 * Score of a finding, 0–100, from its evidence:
 *   base   = mean of the three highest evidence scores (the qualification engine's 0–100 score)
 *   + 3 per independent creator beyond the first, at most +15
 *   + 10 when the evidence level is "demonstrated"
 *   − 15 when every cited post is older than half the lens window (the idea is going stale)
 * clamped to 0–100 and rounded to one decimal.
 */
export function findingScore(input: { evidenceScores: readonly number[]; creators: number; level: EvidenceLevel; allOld: boolean }): number {
  const scores = input.evidenceScores.filter((s) => Number.isFinite(s)).sort((a, b) => b - a).slice(0, 3);
  const base = scores.length > 0 ? scores.reduce((a, b) => a + b, 0) / scores.length : 0;
  const creators = Math.max(0, Math.floor(input.creators));
  let score = base + Math.min(15, 3 * Math.max(0, creators - 1));
  if (input.level === "demonstrated") score += 10;
  if (input.allOld) score -= 15;
  return Math.round(Math.min(100, Math.max(0, score)) * 10) / 10;
}

/** True when every item was posted more than half of `windowDays` before `now`. */
export function allOlderThanHalfWindow(items: readonly Pick<EvidenceItem, "posted_at">[], now: Date, windowDays: number): boolean {
  if (items.length === 0) return false;
  const limit = (windowDays / 2) * DAY_MS;
  return items.every((item) => {
    const t = Date.parse(item.posted_at);
    return Number.isFinite(t) && now.getTime() - t > limit;
  });
}

/* ------------------------------------------------------------------------------------------------
 * References: only aliases that were supplied may be cited
 * ---------------------------------------------------------------------------------------------- */

const ROLE_RANK: Record<EvidenceItem["role"], number> = { example: 0, emerging: 1, discussion: 2 };

/**
 * The evidence a model item may rest on: its references resolved against the items that were
 * supplied (unknown aliases dropped, repeats removed), then ordered proven → emerging →
 * discussion, one per creator first, strongest first, at most `max`. Aliases are kept as given.
 */
export function chooseCited(items: readonly EvidenceItem[], refs: readonly unknown[], max = FINDING_EVIDENCE_MAX): EvidenceItem[] {
  const byAlias = new Map(items.map((item) => [item.alias, item]));
  const seen = new Set<string>();
  const resolved: EvidenceItem[] = [];
  for (const ref of refs) {
    if (typeof ref !== "string") continue;
    const alias = ref.trim().replace(/^\[|\]$/g, "").toUpperCase();
    const item = byAlias.get(alias);
    if (!item || seen.has(alias)) continue;
    seen.add(alias);
    resolved.push(item);
  }
  const ordered = [...resolved].sort((a, b) => ROLE_RANK[a.role] - ROLE_RANK[b.role] || b.score - a.score || a.alias.localeCompare(b.alias));
  const handles = new Set<string>();
  const first: EvidenceItem[] = [];
  const rest: EvidenceItem[] = [];
  for (const item of ordered) {
    const key = item.handle.toLowerCase();
    if (handles.has(key)) rest.push(item);
    else {
      handles.add(key);
      first.push(item);
    }
  }
  return [...first, ...rest].slice(0, Math.max(0, max));
}

const REF_GROUP = /\s*\[\s*(P\d{1,3}(?:\s*[,;/&]\s*P\d{1,3}|\s+P\d{1,3})*)\s*\]/gi;
const BARE_REF = /\bP(\d{1,3})\b/g;

/** Remove every evidence reference ("[P3]", "[P1, P4]", bare "P2"). For titles. */
export function stripReferences(text: string): string {
  return tidy(text.replace(REF_GROUP, "").replace(BARE_REF, ""));
}

/** Keep references to supplied aliases only; drop the rest (and empty brackets). */
export function keepKnownReferences(text: string, allowed: ReadonlySet<string>): string {
  const groups = text.replace(REF_GROUP, (_match, inner: string) => {
    const kept = (inner.match(/P\d{1,3}/gi) ?? []).map((a) => a.toUpperCase()).filter((a) => allowed.has(a));
    const unique = [...new Set(kept)];
    return unique.length > 0 ? ` ${unique.map((a) => `[${a}]`).join("")}` : "";
  });
  const bare = groups.replace(/(\[)?\bP(\d{1,3})\b(\])?/g, (match: string, open: string | undefined, digits: string, close: string | undefined) => {
    if (open && close) return allowed.has(`P${Number(digits)}`) ? `[P${Number(digits)}]` : "";
    return allowed.has(`P${Number(digits)}`) ? match : "";
  });
  return tidy(bare);
}

/**
 * Text written against one alias, re-addressed to another: references to `from` become `to`,
 * references to anything else are removed. Pure.
 */
export function retargetReference(text: string, from: string, to: string): string {
  const kept = keepKnownReferences(text, new Set([from]));
  if (from === to || !/^P\d{1,3}$/.test(from)) return kept;
  return kept.replace(new RegExp(`\\b${from}\\b`, "g"), to);
}

/* ------------------------------------------------------------------------------------------------
 * Wording: customer-facing rules for everything a lens writes
 * ---------------------------------------------------------------------------------------------- */

/**
 * Sentences carrying any of these are dropped: they leak how the product works or make claims
 * we never make. A term is allowed when the subject itself is about it (a topic on language
 * models may say "language model").
 */
const DROP_SENTENCE: readonly RegExp[] = [
  /\bgrok\b/i,
  /\bx\.?ai\b/i,
  /\bcorpus\b/i,
  /\bingest(?:s|ed|ion|ing)?\b/i,
  /\bsystem prompt\b/i,
  /\b(?:language model|llm)s?\b/i,
  /\bx search\b/i,
  /\b(?:the|our|data|search|ai) providers?\b/i,
  /\bour (?:pipeline|queue|workers?|database|tables?|schema|model|prompts?)\b/i,
  /\breal[- ]?time\b/i,
  /\bguarantee(?:s|d)?\b/i,
  /\ball (?:the )?posts\b/i,
  /\bverified\b/i,
  /\bunqualified\b/i,
  /\bqualified (?:posts?|examples?)\b/i,
  /\b(?:outlier|baseline) scores?\b/i,
];

const REWRITE: readonly [RegExp, string][] = [
  [/\boutliers\b/gi, "breakouts"],
  [/\boutlier\b/gi, "breakout"],
  [/\bbaselines\b/gi, "usual results"],
  [/\bbaseline\b/gi, "usual results"],
];

function splitSentences(text: string): string[] {
  return text.split(/(?<=[.!?])\s+/).filter((s) => s.trim() !== "");
}

function tidy(text: string): string {
  return text
    .replace(/[ \t ]+/g, " ")
    .replace(/\s+([.,;:!?])/g, "$1")
    .replace(/\(\s*\)/g, "")
    .replace(/^[\s,;:—–-]+/, "")
    .replace(/[\s,;:—–-]+$/, "")
    .trim();
}

/** Drop sentences that break the wording rules, then use the customer words for what remains. */
export function applyWording(text: string, exempt = ""): string {
  const kept = splitSentences(text).filter((sentence) => !DROP_SENTENCE.some((re) => re.test(sentence) && !re.test(exempt)));
  let out = kept.join(" ");
  for (const [re, replacement] of REWRITE) out = out.replace(re, replacement);
  return tidy(out);
}

/** Remove account handles and links (titles of findings that are not about one post or one creator). */
export function stripHandlesAndLinks(text: string): string {
  return tidy(
    text
      .replace(/https?:\/\/\S+/gi, "")
      .replace(/\bwww\.\S+/gi, "")
      .replace(/(^|[^\w])@[A-Za-z0-9_]{1,15}\b/g, "$1"),
  );
}

function stripLinks(text: string): string {
  return tidy(text.replace(/https?:\/\/\S+/gi, "").replace(/\bwww\.\S+/gi, ""));
}

/**
 * Shorten to `max` characters: at a sentence end when one falls late enough (`sentence`), else at
 * a word boundary with an ellipsis. Never leaves half a reference behind.
 */
export function clipText(text: string, max: number, opts: { sentence?: boolean } = {}): string {
  if (text.length <= max) return text;
  if (opts.sentence) {
    const cut = text.slice(0, max);
    const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("! "), cut.lastIndexOf("? "), /[.!?]$/.test(cut) ? cut.length - 1 : -1);
    if (end >= max * 0.4) return tidy(cut.slice(0, end + 1));
  }
  const room = text.slice(0, Math.max(1, max - 1));
  const space = room.lastIndexOf(" ");
  const base = (space >= max * 0.5 ? room.slice(0, space) : room).replace(/\[[^\]]*$/, "");
  return `${tidy(base)}…`;
}

export type TextGuard = {
  /** Numbers the text may quote. */
  support: FigureSupport;
  /** Aliases the text may reference. */
  refs: ReadonlySet<string>;
  /** The subject's own wording (terms it contains are not treated as internal). */
  exempt: string;
};

export function makeGuard(cited: readonly EvidenceItem[], topic: Pick<LibraryTopic, "name" | "description">, extra?: (support: FigureSupport) => FigureSupport): TextGuard {
  // A number in the subject's own name ("10k steps") is part of a name, not a claim about results.
  const base = addTextSupport(supportFromEvidence(cited, emptySupport()), topic.name);
  return {
    support: extra ? extra(base) : base,
    refs: new Set(cited.map((item) => item.alias)),
    exempt: `${topic.name} ${topic.description ?? ""}`,
  };
}

/**
 * Model-written body text → text a customer may read: control characters removed, wording rules
 * applied, references limited to cited evidence, links removed, every sentence with a figure the
 * evidence does not support removed, then clipped. Empty when nothing survives.
 */
export function guardText(value: unknown, guard: TextGuard, max = FIELD_MAX, opts: { sentence?: boolean } = {}): string {
  let text = cleanText(value, 4000).replace(/\s+/g, " ");
  if (!text) return "";
  text = applyWording(text, guard.exempt);
  text = keepKnownReferences(text, guard.refs);
  text = stripLinks(text);
  text = removeUnsupported(text, guard.support).text;
  text = tidy(text);
  if (!/[\p{L}\p{N}]/u.test(text)) return "";
  return clipText(text, max, { sentence: opts.sentence ?? true });
}

/** As `guardText`, for a title: one line, no references, no handles unless allowed, ≤ TITLE_MAX. */
export function guardTitle(value: unknown, guard: TextGuard, opts: { keepHandles?: boolean } = {}): string {
  let text = cleanText(value, 1000).replace(/\s+/g, " ");
  if (!text) return "";
  text = applyWording(text, guard.exempt);
  text = stripReferences(text);
  text = opts.keepHandles ? stripLinks(text) : stripHandlesAndLinks(text);
  text = removeUnsupported(text, guard.support).text;
  text = tidy(text).replace(/^["'“‘]+|["'”’]+$/g, "");
  if (!/[\p{L}\p{N}]/u.test(text)) return "";
  return clipText(text, TITLE_MAX);
}

/** The summary shown on a card: guarded, ≤ SUMMARY_MAX, cut at a sentence end where possible. */
export function guardSummary(value: unknown, guard: TextGuard): string {
  return guardText(value, guard, SUMMARY_MAX, { sentence: true });
}

/* ------------------------------------------------------------------------------------------------
 * Originality (opportunities)
 * ---------------------------------------------------------------------------------------------- */

/** True when `text` does not reuse the wording of any source post. Empty text is not original. */
export function isOriginal(text: string, sources: readonly string[]): boolean {
  if (text.trim() === "") return false;
  return checkOriginality(text, sources).original;
}

/* ------------------------------------------------------------------------------------------------
 * Drafts
 * ---------------------------------------------------------------------------------------------- */

export type DraftInput = {
  kind: FindingKind;
  lens: LensKey;
  topicId: string;
  runId: string | null;
  now: Date;
  title: string;
  summary: string;
  body: FindingBody;
  level: EvidenceLevel;
  noveltyKey: string;
};

/** The text a finding cannot exist without. */
export function mainText(body: FindingBody): string {
  switch (body.kind) {
    case "standout_post":
      return body.takeaway;
    case "emerging_topic":
    case "trend":
      return body.description && body.basis ? body.description : "";
    case "pattern":
      return body.observed;
    case "audience_voice":
      return body.insight;
    case "debate":
      return body.positions.filter((p) => p.trim() !== "").length >= 2 ? body.positions.join(" ") : "";
    case "opportunity":
      return body.hook && body.why ? body.hook : "";
    case "creator_to_watch":
      return body.why;
  }
}

/**
 * Finish a finding: counts and score computed from the evidence frozen in its body. Null when the
 * title or the main text is empty, or no evidence is left.
 */
export function assembleDraft(input: DraftInput): FindingDraft | null {
  const evidence = input.body.evidence;
  if (evidence.length === 0 || evidence.length > FINDING_EVIDENCE_MAX) return null;
  if (input.title.trim() === "" || mainText(input.body).trim() === "") return null;
  const summary = input.summary.trim() !== "" ? input.summary : clipText(mainText(input.body), SUMMARY_MAX, { sentence: true });
  const creators = distinctHandles(evidence);
  return {
    kind: input.kind,
    topicId: input.topicId,
    title: input.title,
    summary,
    body: input.body,
    evidenceLevel: input.level,
    independentCreators: creators,
    score: findingScore({
      evidenceScores: evidence.map((e) => e.score),
      creators,
      level: input.level,
      allOld: allOlderThanHalfWindow(evidence, input.now, LENS_WINDOW_DAYS[input.lens]),
    }),
    lens: input.lens,
    sourceRunId: input.runId,
    noveltyKey: input.noveltyKey,
    postIds: [...new Set(evidence.map((e) => e.post_id))],
  };
}

/**
 * Last check before storage. Returns the reason a draft may not be stored, or null when it may.
 * Catches a lens that breaks the contract instead of letting a malformed finding reach customers.
 */
export function draftProblem(draft: FindingDraft, lens: LensKey, topicId: string): string | null {
  if (!LENS_FINDING_KINDS[lens].includes(draft.kind)) return "kind_not_written_by_lens";
  if (draft.topicId !== topicId) return "wrong_topic";
  if (draft.body.kind !== draft.kind) return "body_kind_mismatch";
  if (draft.lens !== lens) return "wrong_lens";
  if (draft.title.trim() === "" || draft.title.length > TITLE_MAX) return "bad_title";
  if (draft.summary.trim() === "" || draft.summary.length > SUMMARY_MAX) return "bad_summary";
  if (mainText(draft.body).trim() === "") return "empty_main_text";
  const evidence = draft.body.evidence;
  if (evidence.length === 0 || evidence.length > FINDING_EVIDENCE_MAX) return "bad_evidence_count";
  const ids = new Set(evidence.map((e) => e.post_id));
  if (draft.postIds.length !== ids.size || draft.postIds.some((id) => !ids.has(id))) return "post_ids_mismatch";
  if (draft.independentCreators !== distinctHandles(evidence)) return "creator_count_mismatch";
  if (!Number.isFinite(draft.score) || draft.score < 0 || draft.score > 100) return "bad_score";
  if (draft.noveltyKey.trim() === "") return "missing_identity";
  if (draft.kind === "standout_post" && (evidence.length !== 1 || evidence[0].role !== "example")) return "standout_not_proven";
  if (draft.kind === "opportunity" && draft.evidenceLevel !== "signal") return "opportunity_level";
  if (draft.kind === "opportunity" && !evidence.some((e) => e.role !== "discussion")) return "opportunity_without_signal";
  if ((draft.kind === "pattern" || draft.kind === "creator_to_watch" || draft.kind === "emerging_topic" || draft.kind === "trend") && evidence.some((e) => e.role === "discussion")) {
    return "discussion_as_proof";
  }
  return null;
}

/* ------------------------------------------------------------------------------------------------
 * I/O helpers: evidence, current findings, the model
 * ---------------------------------------------------------------------------------------------- */

export function emptyOutcome(evidenceCount: number, note: string | null, costUsd = 0): LensOutcome {
  return { drafts: [], evidenceCount, costUsd, note };
}

/**
 * What the library holds on the topic for this lens: posts judged on-topic for THIS topic (at least
 * the policy's relevance), published within the lens window, measured again with the live rules.
 */
export async function loadLensEvidence(ctx: LensContext, lens: LensKey, opts: { windowDays?: number } = {}): Promise<EvidenceRow[]> {
  const days = opts.windowDays ?? LENS_WINDOW_DAYS[lens];
  return loadTopicEvidence(ctx.topic.id, {
    since: new Date(ctx.now.getTime() - days * DAY_MS),
    minRelevance: ctx.policy.sources.minRelevance,
    limit: EVIDENCE_LIMIT,
    policy: ctx.policy,
    now: ctx.now,
  });
}

/** The topic's current findings of these kinds, newest first. */
export async function currentFindings(ctx: LensContext, kinds: FindingKind[], limit = 40): Promise<Finding[]> {
  return listFindings({ topicIds: [ctx.topic.id], kinds, order: "recent", limit }, ctx.now);
}

/** The de-duplication note given to the model with the titles of the topic's current findings. */
export function titlesContext(titles: readonly string[], lead: string | null = null): string | null {
  const unique = [...new Set(titles.map((t) => t.trim()).filter(Boolean))].slice(0, 30);
  const parts: string[] = [];
  if (lead) parts.push(lead);
  if (unique.length > 0) {
    parts.push(
      [
        "Findings already published on this subject. When an item means the same thing as one of these, reuse that title exactly instead of inventing a new one:",
        ...unique.map((t) => `- ${t}`),
      ].join("\n"),
    );
  }
  return parts.length > 0 ? parts.join("\n\n") : null;
}

export function modelFor(lens: LensKey, policy: Policy): string {
  return lens === "patterns" || lens === "opportunities" ? policy.models.synthesis : policy.models.light;
}

export function todayOf(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/** One lens call to the model. The cost is reported through `ctx.onCost` at once. */
export async function callLens(ctx: LensContext, lens: LensKey, evidence: EvidenceItem[], opts: { context: string | null; max: number }): Promise<{ draft: LensDraft; costUsd: number }> {
  const result = await analyseLens(ctx.call, {
    model: modelFor(lens, ctx.policy),
    today: todayOf(ctx.now),
    lens,
    topic: { name: ctx.topic.name, description: ctx.topic.description ?? "" },
    evidence,
    context: opts.context,
    max: Math.max(1, Math.min(12, Math.floor(opts.max))),
  });
  const cost = Number.isFinite(result.costUsd) && result.costUsd > 0 ? result.costUsd : 0;
  ctx.onCost?.(cost);
  return { draft: result.data, costUsd: cost };
}
