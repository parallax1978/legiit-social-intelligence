import "server-only";
import { themeKey, type FindingDraft } from "@/lib/feed/store";
import { AudienceVoiceBodySchema } from "@/lib/feed/types";
import { pickEvidence, toEvidenceItems } from "@/lib/research/evidence";
import {
  MODEL_EVIDENCE_MAX,
  assembleDraft,
  audienceLevel,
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
  titlesContext,
  voicesGate,
  voicesPool,
  type LensContext,
  type LensOutcome,
} from "./shared";

/**
 * Audience Listener: what people ask, complain about, want, object to and believe. Any on-topic
 * post with real interactions may be used, ordinary discussion included — these findings describe
 * what people say, not what performs. An insight is kept only when at least two different accounts
 * say it; it is demonstrated when at least four do.
 */

const INSIGHTS_PER_PASS = 4;
const VOICE_KINDS = AudienceVoiceBodySchema.shape.voice_kind.options;

export async function analyse(ctx: LensContext): Promise<LensOutcome> {
  const rows = await loadLensEvidence(ctx, "voices");
  const pool = voicesPool(rows);
  const gate = voicesGate(pool);
  if (!gate.ok) return emptyOutcome(pool.length, gate.note);

  const picked = pickEvidence(pool, {
    examples: 6,
    emerging: 4,
    context: MODEL_EVIDENCE_MAX - 10,
    maxPerCreator: ctx.policy.sources.maxExamplesPerCreator,
  });
  const items = toEvidenceItems(picked);
  const current = await currentFindings(ctx, ["audience_voice"]);
  const { draft, costUsd } = await callLens(ctx, "voices", items, { context: titlesContext(current.map((f) => f.title)), max: INSIGHTS_PER_PASS });
  if (draft.lens !== "voices") return emptyOutcome(pool.length, "The analysis came back in an unexpected shape.", costUsd);

  const drafts: FindingDraft[] = [];
  let thin = 0;
  for (const insight of draft.insights.slice(0, INSIGHTS_PER_PASS)) {
    const cited = chooseCited(items, insight.evidence);
    const accounts = distinctHandles(cited);
    if (accounts < 2) {
      thin++;
      continue;
    }
    const kind = VOICE_KINDS.find((k) => k === insight.kind);
    if (!kind) continue;
    const guard = makeGuard(cited, ctx.topic);
    const title = guardTitle(insight.title, guard);
    const built = assembleDraft({
      kind: "audience_voice",
      lens: "voices",
      topicId: ctx.topic.id,
      runId: ctx.runId,
      now: ctx.now,
      title,
      summary: guardSummary(insight.insight, guard),
      body: { kind: "audience_voice", voice_kind: kind, insight: guardText(insight.insight, guard), evidence: cited },
      level: audienceLevel(accounts),
      noveltyKey: themeKey(title),
    });
    if (built) drafts.push(built);
  }
  return {
    drafts,
    evidenceCount: pool.length,
    costUsd,
    note: thin > 0 ? `${thin} ${thin === 1 ? "insight was" : "insights were"} said by only one account and left out.` : null,
  };
}
