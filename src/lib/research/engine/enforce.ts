/**
 * Report enforcement — the writing model proposes, this code decides.
 *
 * Every rule that keeps a report honest is applied here, after the model has written its draft:
 * references must point at posts we actually hold, claims of what works must rest on proven or
 * emerging posts (never on ordinary discussion, never on a Low reach post), early signals may not
 * be dressed up as proof, pattern strength and trend status are counted by code, opportunities may
 * not copy the posts they learn from, and every figure must be one the evidence supports.
 *
 * Also the evidence-selection rules that run before the writer: how many posts of each kind a
 * report shows (by mode and depth), and the reserve that keeps smaller creators from being crowded
 * out by large accounts.
 *
 * Pure: no I/O.
 */
import { checkOriginality } from "@/lib/intel/originality";
import { isProvenExample } from "@/lib/intel/qualify";
import { evidenceWeight, type Rankable } from "@/lib/intel/select";
import { classifyTrend, type TrendPost } from "@/lib/intel/trend";
import type { DepthName } from "../context";
import type { EvidenceMix } from "../evidence";
import {
  addStatsSupport,
  addTextSupport,
  checkFields,
  checkFigures,
  removeUnsupported,
  supportFromEvidence,
  type Figure,
  type FigureSupport,
} from "../figures";
import { ReportSchema, type Brief, type EvidenceItem, type Report, type ReportDraft, type ResearchMode } from "../types";
import { CODE_SENTENCE, NOT_A_TREND, clip, summaryFromEvidence } from "./fallback";

/* ------------------------------------------------------------------------------------------------
 * Evidence selection
 * ---------------------------------------------------------------------------------------------- */

type MixBase = { examples: number; emerging: number; context: number };

const BASE_MIX: Record<ResearchMode, MixBase> = {
  discover_content: { examples: 12, emerging: 6, context: 6 },
  general: { examples: 12, emerging: 6, context: 6 },
  creator_scan: { examples: 12, emerging: 6, context: 6 },
  trend_scan: { examples: 8, emerging: 10, context: 4 },
  audience_voice: { examples: 6, emerging: 4, context: 14 },
  post_investigation: { examples: 6, emerging: 3, context: 4 },
};

/** How strongly the depth scales the number of proven examples shown. */
const EXAMPLE_SCALE: Record<DepthName, number> = { quick: 0.7, standard: 1, deep: 1.4, background: 1 };

/** How many posts of each kind a report puts in front of the writer and the reader. */
export function evidenceMixFor(mode: ResearchMode, depthName: DepthName, maxPerCreator: number): EvidenceMix {
  const base = BASE_MIX[mode];
  return {
    examples: Math.max(1, Math.round(base.examples * EXAMPLE_SCALE[depthName])),
    emerging: base.emerging,
    context: base.context,
    maxPerCreator: Math.max(1, Math.floor(maxPerCreator)),
  };
}

/** What the smaller-creator reserve needs to know about a post. */
export type ReserveRow = Rankable & { post: { followers: number | null } };

/** A small account: flagged so by the qualification engine, or with a known follower count below the threshold. */
export function isSmallAccount(row: ReserveRow, smallAccountFollowers: number): boolean {
  if (row.assessment.flags.smallAccount) return true;
  return row.post.followers !== null && row.post.followers < smallAccountFollowers;
}

function byWeight(a: Rankable, b: Rankable): number {
  return evidenceWeight(b) - evidenceWeight(a) || a.id.localeCompare(b.id);
}

/**
 * Keep large accounts from crowding out smaller ones. When proven examples from small accounts
 * were left out, swap them in for the lowest-weighted proven examples from large accounts (or
 * accounts of unknown size) until at least a third of the example slots (rounded down, minimum 1)
 * hold small-account examples, or none are left. The per-creator cap still holds.
 */
export function reserveSmallCreators<T extends ReserveRow>(
  picked: readonly T[],
  pool: readonly T[],
  opts: { exampleSlots: number; smallAccountFollowers: number; maxPerCreator: number },
): T[] {
  const proven = (r: T) => isProvenExample(r.assessment);
  const small = (r: T) => isSmallAccount(r, opts.smallAccountFollowers);
  const target = Math.max(1, Math.floor(opts.exampleSlots / 3));

  const out = [...picked];
  let have = out.filter((r) => proven(r) && small(r)).length;
  if (have >= target) return out;

  const pickedIds = new Set(out.map((r) => r.id));
  const counts = new Map<string, number>();
  for (const r of out) counts.set(r.creatorKey, (counts.get(r.creatorKey) ?? 0) + 1);
  const candidates = pool.filter((r) => proven(r) && small(r) && !pickedIds.has(r.id)).sort(byWeight);

  let swapped = false;
  for (const candidate of candidates) {
    if (have >= target) break;
    let victim = -1;
    for (let i = 0; i < out.length; i++) {
      const r = out[i];
      if (!proven(r) || small(r)) continue;
      if (victim === -1 || byWeight(out[victim], r) < 0) victim = i;
    }
    if (victim === -1) break;
    const leaving = out[victim];
    const already = (counts.get(candidate.creatorKey) ?? 0) - (leaving.creatorKey === candidate.creatorKey ? 1 : 0);
    if (already >= opts.maxPerCreator) continue;
    counts.set(leaving.creatorKey, (counts.get(leaving.creatorKey) ?? 1) - 1);
    counts.set(candidate.creatorKey, (counts.get(candidate.creatorKey) ?? 0) + 1);
    out[victim] = candidate;
    have++;
    swapped = true;
  }
  if (!swapped) return out;
  const examples = out.filter(proven).sort(byWeight);
  return [...examples, ...out.filter((r) => !proven(r))];
}

/** A Low reach post must never reach a report, except the post the customer asked about. */
export function assertNoLowReach(evidence: readonly EvidenceItem[], allowedAlias: string | null): void {
  const bad = evidence.filter((e) => e.classification === "unqualified" && e.alias !== allowedAlias);
  if (bad.length > 0) throw new Error(`Low reach posts may not be used as report evidence (${bad.map((e) => e.alias).join(", ")})`);
}

/* ------------------------------------------------------------------------------------------------
 * References
 * ---------------------------------------------------------------------------------------------- */

function normAlias(raw: string): string {
  return `P${Number(raw.replace(/^p/i, ""))}`;
}

/** Every "P3"-style reference in a text, normalised, in order of first appearance. */
export function referencesIn(text: string | null | undefined): string[] {
  if (!text) return [];
  const seen = new Set<string>();
  for (const m of text.matchAll(/\bP(\d{1,3})\b/g)) seen.add(`P${Number(m[1])}`);
  return [...seen];
}

function tidy(text: string): string {
  return text
    .split("\n")
    .map((line) =>
      line
        .replace(/\(\s*\)|\[\s*\]/g, "")
        .replace(/[ \t]{2,}/g, " ")
        .replace(/[ \t]+([.,;:!?])/g, "$1")
        .trimEnd(),
    )
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Remove references to posts that are not in the evidence, from brackets and from running text. */
export function stripUnknownRefs(text: string, known: ReadonlySet<string>): string {
  if (!text) return "";
  const bracketed = text.replace(/[ \t]?[[(]([^[\]()\n]{1,80})[\])]/g, (match: string, inner: string) => {
    const parts = inner
      .split(/[,;\s]+|\band\b/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length === 0 || !parts.every((p) => /^P\d{1,3}$/i.test(p))) return match;
    const keep = [...new Set(parts.map(normAlias).filter((a) => known.has(a)))];
    if (keep.length === 0) return "";
    return `${/^[ \t]/.test(match) ? " " : ""}[${keep.join(", ")}]`;
  });
  const bare = bracketed.replace(/\bP(\d{1,3})\b/g, (m: string, d: string) => (known.has(`P${Number(d)}`) ? m : ""));
  return tidy(bare);
}

/* ------------------------------------------------------------------------------------------------
 * Wording
 * ---------------------------------------------------------------------------------------------- */

const PROOF_WORDING = /\b(?:proves|proved|proven|always|guarantee|guarantees|guaranteed|the best|works every time)\b/i;
const NEGATED_PROOF = /(?:\bnot|n['’]t|\byet to be|\bno)\s+(?:yet\s+)?(?:been\s+)?(?:proven|proved)\b/gi;

/** True when a text claims proof ("proven", "always", "guaranteed", "the best", "works every time"). */
export function hasProofWording(...texts: readonly string[]): boolean {
  return texts.some((t) => PROOF_WORDING.test(t.replace(NEGATED_PROOF, " ")));
}

const OTHER_PLATFORMS = /\b(?:linkedin|instagram|insta|tiktok|youtube|facebook|reddit|pinterest|snapchat|substack)\b/i;
const UNANSWERABLE =
  /\b(?:demographics?|age groups?|genders?|income|revenue|sales|conversions?|roi|profits?|dms?|direct messages?|private messages?|email lists?|my analytics|ad spend|paid ads?)\b/i;
const QUESTION_START = /^(?:what|which|how|why|who|whose|when|where|is|are|do|does|did|can|could|should|would|will|has|have)\b/i;

/**
 * Suggested next questions the product can actually answer: about posts on X, phrased as a
 * question, no references, no other platforms, nothing we cannot see (sales, audiences' private
 * data). At most five.
 */
export function cleanFollowups(items: readonly string[], support?: FigureSupport): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of items) {
    let q = raw
      .replace(/\[[^\]]*\]/g, " ")
      .replace(/\bP\d{1,3}\b/g, " ")
      .replace(/\s+/g, " ")
      .replace(/\s+([?.!,;:])/g, "$1")
      .trim();
    if (q.length < 8 || q.length > 200) continue;
    if (OTHER_PLATFORMS.test(q) || UNANSWERABLE.test(q)) continue;
    if (support && !checkFigures(q, support).ok) continue;
    if (!q.endsWith("?")) {
      if (!QUESTION_START.test(q)) continue;
      q = `${q.replace(/[.!;:,]+$/, "")}?`;
    }
    const key = q.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(q);
    if (out.length >= 5) break;
  }
  return out;
}

function dedupeTexts(items: readonly string[]): string[] {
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

function wordsOf(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .split(" ")
      .filter((w) => w.length > 2)
      .map((w) => (w.length > 3 && w.endsWith("s") ? w.slice(0, -1) : w)),
  );
}

function similar(a: Set<string>, b: Set<string>): boolean {
  if (a.size === 0 || b.size === 0) return false;
  let shared = 0;
  for (const w of a) if (b.has(w)) shared++;
  // Mostly the same words, or a short sentence whose words are nearly all in the other one.
  const smaller = Math.min(a.size, b.size);
  return shared / (a.size + b.size - shared) >= 0.6 || (smaller >= 4 && shared / smaller >= 0.8);
}

/**
 * Limitations: code's caveats first, then the writer's, sentence by sentence, leaving out any sentence
 * that says again what an earlier one already said (the writer often restates a caveat in its own words).
 * Pure.
 */
export function mergeLimitations(code: readonly string[], written: readonly string[]): string[] {
  const kept = dedupeTexts(code.map((l) => l.trim()).filter(Boolean));
  const said = kept.map(wordsOf);
  for (const line of written) {
    const sentences = line.split(/(?<=[.!?])\s+(?=[A-Z0-9"“(\[])/).map((s) => s.trim()).filter(Boolean);
    const fresh: string[] = [];
    for (const sentence of sentences) {
      const words = wordsOf(sentence);
      if (said.some((w) => similar(w, words))) continue;
      said.push(words);
      fresh.push(sentence);
    }
    if (fresh.length > 0) kept.push(fresh.join(" "));
  }
  return dedupeTexts(kept);
}

/* ------------------------------------------------------------------------------------------------
 * Enforcement
 * ---------------------------------------------------------------------------------------------- */

/** Everything in a report except what code attaches at the end. */
export type ReportBody = Omit<Report, "version" | "evidence" | "window" | "generated_at">;

export type EnforceContext = {
  mode: ResearchMode;
  /** The picked evidence, aliased P1…Pn. */
  evidence: readonly EvidenceItem[];
  /** The post the customer asked about (post_investigation), whatever its class. */
  investigatedAlias: string | null;
  now: Date;
  rules: { patternMinCreators: number; signalMinCreators: number; trendMinCreators: number };
  /** Caveats written by code; they lead the limitations. */
  caveats: readonly string[];
  /** Set by code from the evidence tally (confidenceFor), never by the model. */
  confidence: Report["confidence"];
  /** Numbers the report may quote. */
  support: FigureSupport;
  /** An earlier comparable look at the same trend (for demonstrated growth), when one exists. */
  priorTrend?: (trend: { name: string; postIds: string[] }) => { at: Date; creators: number } | null;
};

export type EnforceOutcome = {
  body: ReportBody;
  /** Figures that still have no support. */
  unsupported: Figure[];
  /** How many items each rule removed (counts only, safe to log). */
  removed: Record<string, number>;
};

type Indexed = { item: EvidenceItem; handleKey: string };

function indexEvidence(ctx: EnforceContext): Map<string, Indexed> {
  const map = new Map<string, Indexed>();
  for (const item of ctx.evidence) {
    // A Low reach post is never support for anything, unless it is the post the customer asked about.
    if (item.classification === "unqualified" && item.alias !== ctx.investigatedAlias) continue;
    map.set(item.alias, { item, handleKey: item.handle.replace(/^@/, "").toLowerCase() });
  }
  return map;
}

/** The numbers a report may quote: the evidence, the code's own counts, and code-written or customer text. */
export function reportSupport(evidence: readonly EvidenceItem[], stats: Record<string, number>, texts: readonly (string | null | undefined)[]): FigureSupport {
  const support = supportFromEvidence(evidence);
  addStatsSupport(support, stats);
  for (const text of texts) addTextSupport(support, text);
  return support;
}

function trendPost(item: EvidenceItem): TrendPost {
  const observed = item.observed_at ? new Date(item.observed_at) : null;
  return {
    creatorKey: item.handle.toLowerCase(),
    postedAt: new Date(item.posted_at),
    classification: item.classification,
    observedVelocity: typeof item.facts.observed_velocity === "number" ? item.facts.observed_velocity : null,
    observedAt: observed && Number.isFinite(observed.getTime()) ? observed : null,
  };
}

/** Apply every report rule to a writer's draft. The model proposes; this decides. */
export function enforceReport(draft: ReportDraft, ctx: EnforceContext): EnforceOutcome {
  const index = indexEvidence(ctx);
  const known = new Set(index.keys());
  const removed: Record<string, number> = {};
  const drop = (rule: string) => {
    removed[rule] = (removed[rule] ?? 0) + 1;
  };
  const clean = (text: string | null | undefined) => stripUnknownRefs(text ?? "", known);
  const refsOf = (listed: readonly string[], ...texts: (string | null | undefined)[]) => {
    const all = [...listed.map((a) => (/^P\d{1,3}$/i.test(a.trim()) ? normAlias(a.trim()) : a)), ...texts.flatMap((t) => referencesIn(t))];
    return [...new Set(all)].filter((a) => known.has(a)).slice(0, 12);
  };
  const roleOf = (alias: string) => index.get(alias)?.item.role ?? null;
  const isProof = (alias: string) => {
    const role = roleOf(alias);
    return role === "example" || role === "emerging";
  };
  const hasExample = (aliases: readonly string[]) => aliases.some((a) => roleOf(a) === "example");
  const evidenceTexts = ctx.evidence.map((e) => e.text);
  const extraLimitations: string[] = [];

  // Key findings: need a proven or emerging post (or discussion, when the question is about the audience).
  const keyFindings: (Report["key_findings"][number] & { rank: number })[] = [];
  for (const kf of draft.key_findings) {
    const title = clip(clean(kf.title), 140);
    const detail = clean(kf.detail);
    if (!title) {
      drop("empty");
      continue;
    }
    const evidence = refsOf(kf.evidence, kf.title, kf.detail);
    const supporting = evidence.filter(
      (a) =>
        isProof(a) ||
        (ctx.mode === "audience_voice" && roleOf(a) === "discussion") ||
        (ctx.mode === "post_investigation" && a === ctx.investigatedAlias),
    );
    if (supporting.length === 0) {
      drop("no_supporting_evidence");
      continue;
    }
    const proven = hasExample(evidence);
    if (!proven && hasProofWording(title, detail)) {
      drop("proof_wording");
      continue;
    }
    keyFindings.push({ title, detail: detail || CODE_SENTENCE.detail, evidence, rank: proven ? 0 : 1 });
  }

  // Patterns: proven or emerging posts only; strength counted from distinct creators.
  const patterns: (Report["patterns"][number] & { rank: number })[] = [];
  for (const p of draft.patterns) {
    const name = clip(clean(p.name), 120);
    const observed = clean(p.observed);
    const interpretation = clean(p.interpretation);
    if (!name) {
      drop("empty");
      continue;
    }
    const evidence = refsOf(p.evidence, p.observed, p.interpretation).filter(isProof);
    if (evidence.length === 0) {
      drop("no_supporting_evidence");
      continue;
    }
    const proven = hasExample(evidence);
    if (!proven && hasProofWording(name, observed, interpretation)) {
      drop("proof_wording");
      continue;
    }
    const creators = new Set(evidence.map((a) => index.get(a)?.handleKey ?? a)).size;
    patterns.push({
      name,
      kind: p.kind,
      observed: observed || CODE_SENTENCE.observed,
      interpretation: interpretation || CODE_SENTENCE.interpretation,
      evidence,
      independent_creators: creators,
      strength: creators >= ctx.rules.patternMinCreators ? "repeated" : "single_example",
      rank: proven ? 0 : 1,
    });
  }

  // Trends: the status is decided by the trend rules, never by the model.
  const trendRules = {
    signalMinCreators: Math.max(2, ctx.rules.signalMinCreators),
    trendMinCreators: Math.max(2, ctx.rules.trendMinCreators),
  };
  const trends: Report["trends"] = [];
  for (const t of draft.trends) {
    const name = clip(clean(t.name), 120);
    if (!name) {
      drop("empty");
      continue;
    }
    const evidence = refsOf(t.evidence, t.description).filter(isProof);
    if (evidence.length === 0) {
      // Nothing behind it at all: dropped like any unsupported item, not reported as a one-creator trend.
      drop("no_supporting_evidence");
      continue;
    }
    const items = evidence.map((a) => index.get(a)?.item).filter((e): e is EvidenceItem => e !== undefined);
    const prior = ctx.priorTrend?.({ name, postIds: items.map((e) => e.post_id) }) ?? null;
    const verdict = classifyTrend({ posts: items.map(trendPost), now: ctx.now, rules: trendRules, prior });
    if (verdict.status === "isolated") {
      drop("isolated_trend");
      extraLimitations.push(
        verdict.independentCreators <= 1
          ? `${NOT_A_TREND}, so a possible trend resting on a single creator was left out.`
          : `A possible trend was left out because only ${verdict.independentCreators} creators showed it, too few to call it a signal.`,
      );
      continue;
    }
    trends.push({
      name,
      status: verdict.status,
      description: clean(t.description) || CODE_SENTENCE.description,
      basis: verdict.basis,
      evidence,
      independent_creators: verdict.independentCreators,
    });
  }

  // Audience and debates may rest on discussion.
  const audience: Report["audience"] = [];
  for (const a of draft.audience) {
    const insight = clean(a.insight);
    const evidence = refsOf(a.evidence, a.insight);
    if (!insight || evidence.length === 0) {
      drop(insight ? "no_supporting_evidence" : "empty");
      continue;
    }
    audience.push({ insight, kind: a.kind, evidence });
  }
  const debates: Report["debates"] = [];
  for (const d of draft.debates) {
    const topic = clip(clean(d.topic), 160);
    const positions = d.positions.map((p) => clean(p)).filter(Boolean).slice(0, 4);
    const evidence = refsOf(d.evidence, d.topic, ...d.positions);
    if (!topic || evidence.length === 0) {
      drop(topic ? "no_supporting_evidence" : "empty");
      continue;
    }
    debates.push({ topic, positions, evidence });
  }

  // Opportunities: grounded in proven or emerging posts, and never a copy of them.
  const opportunities: (Report["opportunities"][number] & { rank: number })[] = [];
  for (const o of draft.opportunities) {
    const title = clip(clean(o.title), 140);
    const hook = clean(o.hook);
    const originalAngle = clean(o.original_angle);
    const topic = clean(o.topic);
    const why = clean(o.why);
    if (!title || !hook) {
      drop("empty");
      continue;
    }
    if (!originalAngle) {
      drop("no_original_angle");
      continue;
    }
    const evidence = refsOf(o.evidence, o.title, o.why, o.topic);
    if (!evidence.some(isProof)) {
      drop("no_supporting_evidence");
      continue;
    }
    if (!checkOriginality(hook, evidenceTexts).original || !checkOriginality(originalAngle, evidenceTexts).original) {
      drop("copied");
      continue;
    }
    const proven = hasExample(evidence);
    if (!proven && hasProofWording(title, topic, why)) {
      drop("proof_wording");
      continue;
    }
    opportunities.push({
      title,
      topic: topic || title,
      hook,
      format: clean(o.format),
      audience: clean(o.audience),
      why: why || CODE_SENTENCE.why,
      original_angle: originalAngle,
      evidence,
      rank: proven ? 0 : 1,
    });
  }

  // Creators: must be the author of a proven or emerging post here; one entry per creator.
  const creators: Report["creators"] = [];
  const byHandle = new Map<string, number>();
  for (const c of draft.creators) {
    const key = c.handle.replace(/^@/, "").trim().toLowerCase();
    const theirs = [...index.values()].filter((x) => x.handleKey === key && isProof(x.item.alias)).map((x) => x.item.alias);
    if (!key || theirs.length === 0) {
      drop("unknown_creator");
      continue;
    }
    const cited = refsOf(c.evidence, c.why).filter((a) => theirs.includes(a));
    const evidence = cited.length > 0 ? cited : theirs.slice(0, 3);
    const handle = index.get(evidence[0])?.item.handle ?? c.handle.replace(/^@/, "");
    const at = byHandle.get(key);
    if (at !== undefined) {
      const merged = creators[at];
      merged.evidence = [...new Set([...merged.evidence, ...evidence])].slice(0, 12);
      drop("duplicate_creator");
      continue;
    }
    byHandle.set(key, creators.length);
    creators.push({ handle, why: clean(c.why) || CODE_SENTENCE.creator, evidence });
  }

  const limitations = mergeLimitations([...ctx.caveats, ...extraLimitations], draft.limitations.map((l) => clean(l)))
    .map((l) => clip(l, 240))
    .filter(Boolean)
    .slice(0, 12);

  const byRank = <T extends { rank: number }>(items: T[]): Omit<T, "rank">[] =>
    items
      .map((item, i) => ({ item, i }))
      .sort((a, b) => a.item.rank - b.item.rank || a.i - b.i)
      .map(({ item }) => {
        const { rank: _rank, ...rest } = item;
        void _rank;
        return rest;
      });

  const body: ReportBody = {
    headline: clip(clean(draft.headline), 160),
    answer: clean(draft.answer),
    confidence: ctx.confidence,
    key_findings: byRank(keyFindings),
    patterns: byRank(patterns),
    trends,
    audience,
    debates,
    opportunities: byRank(opportunities),
    creators,
    limitations,
    followups: cleanFollowups(draft.followups, ctx.support),
  };
  return { body, unsupported: unsupportedFigures(body, ctx.support), removed };
}

/** Every model-written text field of a report body, by name. Code-written fields (trend basis) are left out. */
function textFields(body: ReportBody): Record<string, string> {
  const f: Record<string, string> = { headline: body.headline, answer: body.answer };
  body.key_findings.forEach((k, i) => {
    f[`key_findings.${i}.title`] = k.title;
    f[`key_findings.${i}.detail`] = k.detail;
  });
  body.patterns.forEach((p, i) => {
    f[`patterns.${i}.name`] = p.name;
    f[`patterns.${i}.observed`] = p.observed;
    f[`patterns.${i}.interpretation`] = p.interpretation;
  });
  body.trends.forEach((t, i) => {
    f[`trends.${i}.name`] = t.name;
    f[`trends.${i}.description`] = t.description;
  });
  body.audience.forEach((a, i) => {
    f[`audience.${i}.insight`] = a.insight;
  });
  body.debates.forEach((d, i) => {
    f[`debates.${i}.topic`] = d.topic;
    d.positions.forEach((p, j) => {
      f[`debates.${i}.positions.${j}`] = p;
    });
  });
  body.opportunities.forEach((o, i) => {
    f[`opportunities.${i}.title`] = o.title;
    f[`opportunities.${i}.topic`] = o.topic;
    f[`opportunities.${i}.hook`] = o.hook;
    f[`opportunities.${i}.format`] = o.format;
    f[`opportunities.${i}.audience`] = o.audience;
    f[`opportunities.${i}.why`] = o.why;
    f[`opportunities.${i}.original_angle`] = o.original_angle;
  });
  body.creators.forEach((c, i) => {
    f[`creators.${i}.why`] = c.why;
  });
  body.limitations.forEach((l, i) => {
    f[`limitations.${i}`] = l;
  });
  body.followups.forEach((q, i) => {
    f[`followups.${i}`] = q;
  });
  return f;
}

/** Figures anywhere in the report body that the evidence does not support. */
export function unsupportedFigures(body: ReportBody, support: FigureSupport): Figure[] {
  return checkFields(textFields(body), support).unsupported;
}

/**
 * Remove every sentence that still carries an unsupported figure. A text left empty is replaced
 * by a sentence written by code; an item whose title, name, hook or angle is left empty is dropped.
 */
export function stripUnsupportedFigures(body: ReportBody, support: FigureSupport): ReportBody {
  const strip = (t: string) => removeUnsupported(t, support).text.trim();
  return {
    ...body,
    headline: strip(body.headline),
    answer: strip(body.answer),
    key_findings: body.key_findings.flatMap((k) => {
      const title = strip(k.title);
      return title ? [{ ...k, title, detail: strip(k.detail) || CODE_SENTENCE.detail }] : [];
    }),
    patterns: body.patterns.flatMap((p) => {
      const name = strip(p.name);
      return name ? [{ ...p, name, observed: strip(p.observed) || CODE_SENTENCE.observed, interpretation: strip(p.interpretation) || CODE_SENTENCE.interpretation }] : [];
    }),
    trends: body.trends.flatMap((t) => {
      const name = strip(t.name);
      return name ? [{ ...t, name, description: strip(t.description) || CODE_SENTENCE.description }] : [];
    }),
    audience: body.audience.flatMap((a) => {
      const insight = strip(a.insight);
      return insight ? [{ ...a, insight }] : [];
    }),
    debates: body.debates.flatMap((d) => {
      const topic = strip(d.topic);
      return topic ? [{ ...d, topic, positions: d.positions.map(strip).filter(Boolean) }] : [];
    }),
    opportunities: body.opportunities.flatMap((o) => {
      const title = strip(o.title);
      const hook = strip(o.hook);
      const angle = strip(o.original_angle);
      if (!title || !hook || !angle) return [];
      return [{ ...o, title, hook, original_angle: angle, topic: strip(o.topic) || title, format: strip(o.format), audience: strip(o.audience), why: strip(o.why) || CODE_SENTENCE.why }];
    }),
    creators: body.creators.map((c) => ({ ...c, why: strip(c.why) || CODE_SENTENCE.creator })),
    limitations: body.limitations.map(strip).filter(Boolean),
    followups: body.followups.filter((q) => checkFigures(q, support).ok),
  };
}

/** True when at least one item of the report cites a post. */
export function citesEvidence(body: ReportBody): boolean {
  const sections: { evidence: string[] }[][] = [body.key_findings, body.patterns, body.trends, body.audience, body.debates, body.opportunities, body.creators];
  return sections.some((items) => items.some((item) => item.evidence.length > 0));
}

export type FinalizeInput = {
  ctx: EnforceContext;
  question: string;
  brief: Brief | null;
  window: { from: string; to: string };
};

/**
 * Turn an enforced body into the stored report: when it has no answer or nothing that cites a
 * post, the headline and answer are written by code from the evidence (the customer always gets
 * the evidence); figures are checked one last time; the result is validated.
 */
export function finalizeReport(body: ReportBody, input: FinalizeInput): { report: Report; usedFallback: boolean } {
  const { ctx } = input;
  const fromEvidence = () => summaryFromEvidence({ question: input.question, brief: input.brief, mode: ctx.mode, evidence: ctx.evidence, investigatedAlias: ctx.investigatedAlias });
  // Unsupported figures are removed first: what is left decides whether the writer's report can stand
  // (an item that lost its title to the figure check no longer cites anything).
  let current = stripUnsupportedFigures(body, ctx.support);
  const usedFallback = !current.answer.trim() || !citesEvidence(current);
  if (usedFallback) {
    const parts = fromEvidence();
    current = stripUnsupportedFigures(
      {
        ...current,
        headline: parts.headline,
        answer: parts.answer,
        key_findings: current.key_findings.length > 0 && citesEvidence(current) ? current.key_findings : parts.key_findings,
        creators: current.creators.length > 0 ? current.creators : parts.creators,
      },
      ctx.support,
    );
  } else if (!current.headline.trim()) {
    current = { ...current, headline: removeUnsupported(fromEvidence().headline, ctx.support).text.trim() };
  }
  if (!current.headline.trim()) current = { ...current, headline: clip(`What we found on ${input.brief?.topic.name ?? "your question"}`, 160) };
  if (!current.answer.trim()) current = { ...current, answer: fromEvidence().answer };
  const report = ReportSchema.parse({
    version: 1,
    ...current,
    confidence: ctx.confidence,
    evidence: [...ctx.evidence],
    window: input.window,
    generated_at: ctx.now.toISOString(),
  });
  return { report, usedFallback };
}
