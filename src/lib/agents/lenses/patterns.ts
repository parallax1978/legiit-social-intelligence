import "server-only";
import { getAnalyses, saveAnalyses } from "@/lib/corpus";
import type { PostAnalysis } from "@/lib/corpus/types";
import { themeKey, type FindingDraft } from "@/lib/feed/store";
import { PatternBodySchema } from "@/lib/feed/types";
import { pickEvidence, toEvidenceItems, type EvidenceRow } from "@/lib/research/evidence";
import { analysePosts, type PostAnalysisDraft } from "@/lib/xai";
import {
  ANALYSES_PER_PASS,
  MODEL_EVIDENCE_MAX,
  assembleDraft,
  callLens,
  chooseCited,
  currentFindings,
  distinctHandles,
  emptyOutcome,
  guardSummary,
  guardText,
  guardTitle,
  loadLensEvidence,
  makeGuard,
  patternLevel,
  patternsGate,
  patternsPool,
  titlesContext,
  type LensContext,
  type LensOutcome,
} from "./shared";

/**
 * Pattern Analyst: what keeps working. Studies the proven posts of the last 30 days together with
 * the stored reading of how each one is built (missing readings are made first, at most 25 per
 * pass, and stored so they are never paid for twice). A pattern is kept only when at least
 * `sources.patternMinCreators` independent creators show it among its proven evidence.
 */

const PATTERNS_PER_PASS = 4;
const PATTERN_KINDS = PatternBodySchema.shape.pattern_kind.options;

/** A model reading of a post, in the library's shape. Pure. */
export function toPostAnalysis(postId: string, draft: PostAnalysisDraft): PostAnalysis {
  return {
    postId,
    hook: draft.hook,
    hookType: draft.hook_type,
    format: draft.format,
    angle: draft.angle,
    emotion: draft.emotion,
    narrative: draft.narrative,
    contentType: draft.content_type,
    audienceSignal: draft.audience_signal,
    controversy: draft.controversy,
    isPromotional: draft.is_promotional,
    summary: draft.summary,
  };
}

/** Make and store the readings the picked posts are missing. Returns the cost. */
async function fillAnalyses(ctx: LensContext, rows: readonly EvidenceRow[], analyses: Map<string, PostAnalysis>): Promise<number> {
  const missing = rows.filter((row) => !analyses.has(row.post.id) && row.post.text.trim() !== "").slice(0, ANALYSES_PER_PASS);
  if (missing.length === 0) return 0;
  const byAlias = new Map(missing.map((row, index) => [`P${index + 1}`, row.post.id]));
  const result = await analysePosts(ctx.call, {
    model: ctx.policy.models.light,
    posts: missing.map((row, index) => ({ alias: `P${index + 1}`, text: row.post.text, post_type: row.post.postType, media_type: row.post.mediaType })),
  });
  const cost = Number.isFinite(result.costUsd) && result.costUsd > 0 ? result.costUsd : 0;
  ctx.onCost?.(cost);
  const made: PostAnalysis[] = [];
  for (const draft of result.data.analyses) {
    const postId = byAlias.get(draft.alias);
    if (postId) made.push(toPostAnalysis(postId, draft));
  }
  if (made.length > 0) {
    await saveAnalyses(made, result.model, { now: ctx.now });
    // Read back what was stored: the library cleans and bounds model text before keeping it.
    const stored = await getAnalyses(made.map((a) => a.postId));
    for (const [id, analysis] of stored) analyses.set(id, analysis);
  }
  return cost;
}

export async function analyse(ctx: LensContext): Promise<LensOutcome> {
  const rows = await loadLensEvidence(ctx, "patterns");
  const pool = patternsPool(rows);
  const gate = patternsGate(pool, ctx.policy);
  if (!gate.ok) return emptyOutcome(pool.length, gate.note);

  const picked = pickEvidence(pool, { examples: MODEL_EVIDENCE_MAX, emerging: 0, context: 0, maxPerCreator: ctx.policy.sources.maxExamplesPerCreator });
  const analyses = await getAnalyses(picked.map((r) => r.post.id));
  let costUsd = await fillAnalyses(ctx, picked, analyses);

  const items = toEvidenceItems(picked, { analyses });
  const current = await currentFindings(ctx, ["pattern"]);
  const call = await callLens(ctx, "patterns", items, { context: titlesContext(current.map((f) => f.title)), max: PATTERNS_PER_PASS });
  costUsd += call.costUsd;
  const draft = call.draft;
  if (draft.lens !== "patterns") return emptyOutcome(pool.length, "The analysis came back in an unexpected shape.", costUsd);

  const drafts: FindingDraft[] = [];
  let narrow = 0;
  for (const pattern of draft.patterns.slice(0, PATTERNS_PER_PASS)) {
    const cited = chooseCited(items, pattern.evidence).filter((item) => item.role === "example");
    const level = patternLevel(distinctHandles(cited), cited.length, ctx.policy);
    if (!level) {
      narrow++;
      continue;
    }
    const kind = PATTERN_KINDS.find((k) => k === pattern.kind);
    if (!kind) continue;
    const guard = makeGuard(cited, ctx.topic);
    const title = guardTitle(pattern.name, guard);
    const built = assembleDraft({
      kind: "pattern",
      lens: "patterns",
      topicId: ctx.topic.id,
      runId: ctx.runId,
      now: ctx.now,
      title,
      summary: guardSummary(pattern.observed, guard),
      body: {
        kind: "pattern",
        pattern_kind: kind,
        observed: guardText(pattern.observed, guard),
        interpretation: guardText(pattern.interpretation, guard),
        evidence: cited,
      },
      level,
      noveltyKey: themeKey(title),
    });
    if (built) drafts.push(built);
  }
  return {
    drafts,
    evidenceCount: pool.length,
    costUsd,
    note: narrow > 0 ? `${narrow} ${narrow === 1 ? "pattern was" : "patterns were"} shown by too few creators and left out.` : null,
  };
}
