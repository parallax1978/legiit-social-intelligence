import "server-only";
import { themeKey, type FindingDraft } from "@/lib/feed/store";
import { pickEvidence, toEvidenceItems } from "@/lib/research/evidence";
import {
  MODEL_EVIDENCE_MAX,
  SHORT_FIELD_MAX,
  SUMMARY_MAX,
  assembleDraft,
  audienceLevel,
  callLens,
  chooseCited,
  clipText,
  currentFindings,
  debatesGate,
  debatesPool,
  distinctHandles,
  emptyOutcome,
  guardText,
  guardTitle,
  loadLensEvidence,
  makeGuard,
  titlesContext,
  type LensContext,
  type LensOutcome,
} from "./shared";

/**
 * Debate Monitor: subjects people argue about. Reads on-topic posts that drew replies or quotes;
 * a debate is kept only with at least two distinct positions held by at least two different
 * accounts, and is demonstrated when at least four accounts take part.
 */

const DEBATES_PER_PASS = 3;
const MAX_POSITIONS = 4;

/** Distinct, non-empty positions (case-insensitive), at most four. */
export function cleanPositions(positions: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of positions) {
    const key = p.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(p);
    if (out.length >= MAX_POSITIONS) break;
  }
  return out;
}

/** The card summary of a debate, written by code from its positions. */
export function debateSummary(positions: readonly string[]): string {
  const [first, second, ...others] = positions;
  const ensureStop = (text: string): string => (/[.!?…]$/.test(text) ? text : `${text}.`);
  let text = `Some say: ${ensureStop(first)} Others say: ${ensureStop(second)}`;
  if (others.length > 0) text += ` ${others.length === 1 ? "One more position" : `${others.length} more positions`} in the evidence.`;
  return clipText(text, SUMMARY_MAX, { sentence: true });
}

export async function analyse(ctx: LensContext): Promise<LensOutcome> {
  const rows = await loadLensEvidence(ctx, "debates");
  const pool = debatesPool(rows);
  const gate = debatesGate(pool);
  if (!gate.ok) return emptyOutcome(pool.length, gate.note);

  const picked = pickEvidence(pool, {
    examples: 8,
    emerging: 4,
    context: MODEL_EVIDENCE_MAX - 12,
    maxPerCreator: ctx.policy.sources.maxExamplesPerCreator,
  });
  const items = toEvidenceItems(picked);
  const current = await currentFindings(ctx, ["debate"]);
  const { draft, costUsd } = await callLens(ctx, "debates", items, { context: titlesContext(current.map((f) => f.title)), max: DEBATES_PER_PASS });
  if (draft.lens !== "debates") return emptyOutcome(pool.length, "The analysis came back in an unexpected shape.", costUsd);

  const drafts: FindingDraft[] = [];
  let onesided = 0;
  for (const debate of draft.debates.slice(0, DEBATES_PER_PASS)) {
    const cited = chooseCited(items, debate.evidence);
    const accounts = distinctHandles(cited);
    const guard = makeGuard(cited, ctx.topic);
    const positions = cleanPositions(debate.positions.map((p) => guardText(p, guard, SHORT_FIELD_MAX)));
    if (positions.length < 2 || accounts < 2) {
      onesided++;
      continue;
    }
    const title = guardTitle(debate.topic, guard);
    const built = assembleDraft({
      kind: "debate",
      lens: "debates",
      topicId: ctx.topic.id,
      runId: ctx.runId,
      now: ctx.now,
      title,
      summary: debateSummary(positions),
      body: { kind: "debate", positions, evidence: cited },
      level: audienceLevel(accounts),
      noveltyKey: themeKey(title),
    });
    if (built) drafts.push(built);
  }
  return {
    drafts,
    evidenceCount: pool.length,
    costUsd,
    note: onesided > 0 ? `${onesided} ${onesided === 1 ? "debate lacked" : "debates lacked"} two positions from two different accounts and ${onesided === 1 ? "was" : "were"} left out.` : null,
  };
}
