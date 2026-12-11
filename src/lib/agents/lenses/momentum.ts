import "server-only";
import { matchExisting, themeKey, type FindingDraft } from "@/lib/feed/store";
import type { Finding } from "@/lib/feed/types";
import { classifyTrend, type TrendPost, type TrendRules, type TrendVerdict } from "@/lib/intel/trend";
import { pickEvidence, toEvidenceItems } from "@/lib/research/evidence";
import type { EvidenceItem } from "@/lib/research/types";
import {
  MODEL_EVIDENCE_MAX,
  assembleDraft,
  callLens,
  chooseCited,
  currentFindings,
  emptyOutcome,
  guardSummary,
  guardText,
  guardTitle,
  loadLensEvidence,
  makeGuard,
  momentumFinding,
  momentumGate,
  momentumPool,
  titlesContext,
  type LensContext,
  type LensOutcome,
} from "./shared";

/**
 * Momentum Tracker: what is rising. Reads early signals and young proven posts of the last five
 * days; the model groups them into themes, and code decides what each theme is with classifyTrend,
 * from real observations only: "isolated" themes are dropped, an "emerging_signal" becomes an
 * emerging subject and "demonstrated_growth" a trend. The basis sentence is written by code.
 */

const THEMES_PER_PASS = 4;

/** classifyTrend's view of a post: measured velocity and observation time only when really observed. */
export function trendPost(item: EvidenceItem): TrendPost {
  const posted = new Date(item.posted_at);
  const observed = item.observed_at ? new Date(item.observed_at) : null;
  return {
    creatorKey: item.handle.toLowerCase(),
    postedAt: posted,
    classification: item.classification,
    observedVelocity: typeof item.facts.observed_velocity === "number" ? item.facts.observed_velocity : null,
    observedAt: observed && Number.isFinite(observed.getTime()) ? observed : null,
  };
}

/**
 * What classifyTrend makes of exactly the evidence frozen into the finding. The verdict's creator
 * count, its basis sentence and the comparison with an earlier look (whose count was also taken
 * from frozen evidence) therefore all rest on the same posts. Pure.
 */
export function themeVerdict(cited: readonly EvidenceItem[], now: Date, rules: TrendRules, prior: { at: Date; creators: number } | null): TrendVerdict {
  return classifyTrend({ posts: cited.map(trendPost), now, rules, prior });
}

/** The earlier look at the same theme (its last confirmation and creator count), if one exists. */
function priorLook(findings: readonly Finding[], draft: { title: string; postIds: string[] }): { at: Date; creators: number } | null {
  const candidates = findings.map((f) => ({
    id: f.id,
    novelty_key: themeKey(f.title),
    title: f.title,
    status: "active",
    evidence_level: f.evidenceLevel,
    first_seen_at: f.firstSeenAt,
    postIds: f.body.evidence.map((e) => e.post_id),
  }));
  const match = matchExisting({ kind: "trend", noveltyKey: themeKey(draft.title), title: draft.title, postIds: draft.postIds }, candidates);
  if (!match) return null;
  const finding = findings.find((f) => f.id === match.id);
  if (!finding) return null;
  return { at: new Date(finding.lastConfirmedAt), creators: finding.independentCreators };
}

export async function analyse(ctx: LensContext): Promise<LensOutcome> {
  const rows = await loadLensEvidence(ctx, "momentum");
  const pool = momentumPool(rows, ctx.policy, ctx.now);
  const gate = momentumGate(pool);
  if (!gate.ok) return emptyOutcome(pool.length, gate.note);

  const picked = pickEvidence(pool, {
    examples: MODEL_EVIDENCE_MAX / 2,
    emerging: MODEL_EVIDENCE_MAX / 2,
    context: 0,
    maxPerCreator: ctx.policy.sources.maxExamplesPerCreator,
  });
  const items = toEvidenceItems(picked);
  const current = await currentFindings(ctx, ["emerging_topic", "trend"]);
  const { draft, costUsd } = await callLens(ctx, "momentum", items, { context: titlesContext(current.map((f) => f.title)), max: THEMES_PER_PASS });
  if (draft.lens !== "momentum") return emptyOutcome(pool.length, "The analysis came back in an unexpected shape.", costUsd);

  const rules = {
    signalMinCreators: Math.max(2, ctx.policy.sources.signalMinCreators),
    trendMinCreators: Math.max(2, ctx.policy.sources.trendMinCreators),
  };
  const drafts: FindingDraft[] = [];
  let isolated = 0;
  for (const theme of draft.themes.slice(0, THEMES_PER_PASS)) {
    const cited = chooseCited(items, theme.evidence);
    if (cited.length === 0) continue;
    const guard = makeGuard(cited, ctx.topic);
    const title = guardTitle(theme.name, guard);
    if (!title) continue;
    const verdict = themeVerdict(cited, ctx.now, rules, priorLook(current, { title, postIds: cited.map((c) => c.post_id) }));
    const decided = momentumFinding(verdict);
    if (!decided) {
      isolated++;
      continue;
    }
    const description = guardText(theme.description, guard);
    const body =
      decided.kind === "trend"
        ? { kind: "trend" as const, description, basis: verdict.basis, evidence: cited }
        : { kind: "emerging_topic" as const, description, basis: verdict.basis, evidence: cited };
    const built = assembleDraft({
      kind: decided.kind,
      lens: "momentum",
      topicId: ctx.topic.id,
      runId: ctx.runId,
      now: ctx.now,
      title,
      summary: guardSummary(theme.description, guard),
      body,
      level: decided.level,
      noveltyKey: themeKey(title),
    });
    if (built) drafts.push(built);
  }
  return {
    drafts,
    evidenceCount: pool.length,
    costUsd,
    note: isolated > 0 ? `${isolated} ${isolated === 1 ? "theme rested" : "themes rested"} on too few independent creators and ${isolated === 1 ? "was" : "were"} left out.` : null,
  };
}
