import "server-only";
import { listFindings, themeKey, type FindingDraft } from "@/lib/feed/store";
import { FINDING_KIND_LABEL, type Finding, type FindingKind } from "@/lib/feed/types";
import { pickEvidence, toEvidenceItems } from "@/lib/research/evidence";
import {
  FRESH_FINDING_DAYS,
  MODEL_EVIDENCE_MAX,
  SHORT_FIELD_MAX,
  assembleDraft,
  callLens,
  chooseCited,
  clipText,
  currentFindings,
  emptyOutcome,
  guardSummary,
  guardText,
  guardTitle,
  isOriginal,
  loadLensEvidence,
  makeGuard,
  opportunitiesGate,
  opportunitiesPool,
  stripReferences,
  titlesContext,
  type LensContext,
  type LensOutcome,
} from "./shared";

/**
 * Opportunity Writer: content ideas built on what the other lenses established. Runs after every
 * other lens of the sweep. Reads the topic's findings confirmed in the last ten days (as a digest)
 * and its proven and emerging posts. Each idea must cite at least one proven or emerging post, and
 * its hook and angle must not reuse the wording of any post (copied ideas are dropped). Ideas are
 * always signals: they are suggestions, not established facts.
 */

const IDEAS_PER_PASS = 3;
const DAY_MS = 86_400_000;
const BUILD_ON: FindingKind[] = ["standout_post", "emerging_topic", "trend", "pattern", "audience_voice", "debate", "creator_to_watch"];

/**
 * The digest of fresh findings the model builds on. Shared, public findings only. Their evidence
 * references are removed: they point at other findings' posts, not at the evidence of this call.
 * Pure.
 */
export function findingsDigest(findings: readonly Pick<Finding, "kind" | "title" | "summary">[]): string {
  const lines = findings
    .slice(0, 20)
    .map((f) => `- ${FINDING_KIND_LABEL[f.kind]}: ${clipText(stripReferences(f.title), 140)} — ${clipText(stripReferences(f.summary), 220)}`);
  return ["What our research has established on this subject recently (build the ideas on these):", ...lines].join("\n");
}

/** Hook and angle must both be written fresh, not lifted from any post. Pure. */
export function passesOriginality(idea: { hook: string; original_angle: string }, sources: readonly string[]): boolean {
  return isOriginal(idea.hook, sources) && (idea.original_angle.trim() === "" || isOriginal(idea.original_angle, sources));
}

export async function analyse(ctx: LensContext): Promise<LensOutcome> {
  const since = new Date(ctx.now.getTime() - FRESH_FINDING_DAYS * DAY_MS);
  const fresh = await listFindings({ topicIds: [ctx.topic.id], kinds: BUILD_ON, confirmedSince: since, order: "score", limit: 40 }, ctx.now);
  const rows = await loadLensEvidence(ctx, "opportunities");
  const pool = opportunitiesPool(rows);
  const gate = opportunitiesGate(fresh.length, pool);
  if (!gate.ok) return emptyOutcome(pool.length, gate.note);

  const picked = pickEvidence(pool, { examples: 16, emerging: MODEL_EVIDENCE_MAX - 16, context: 0, maxPerCreator: ctx.policy.sources.maxExamplesPerCreator });
  const items = toEvidenceItems(picked);
  const existing = await currentFindings(ctx, ["opportunity"]);
  const context = titlesContext(
    existing.map((f) => f.title),
    findingsDigest(fresh),
  );
  const { draft, costUsd } = await callLens(ctx, "opportunities", items, { context, max: IDEAS_PER_PASS });
  if (draft.lens !== "opportunities") return emptyOutcome(pool.length, "The analysis came back in an unexpected shape.", costUsd);

  // Originality is judged against every post the idea could have borrowed from, not only those shown.
  const sources = pool.map((row) => row.post.text);
  const drafts: FindingDraft[] = [];
  let copied = 0;
  let unsupported = 0;
  for (const idea of draft.opportunities.slice(0, IDEAS_PER_PASS)) {
    const cited = chooseCited(items, idea.evidence).filter((item) => item.role !== "discussion");
    if (cited.length === 0) {
      unsupported++;
      continue;
    }
    const guard = makeGuard(cited, ctx.topic);
    const hook = guardText(idea.hook, guard, SHORT_FIELD_MAX);
    const originalAngle = guardText(idea.original_angle, guard);
    if (!passesOriginality({ hook, original_angle: originalAngle }, sources)) {
      copied++;
      continue;
    }
    const title = guardTitle(idea.title, guard);
    const why = guardText(idea.why, guard);
    const built = assembleDraft({
      kind: "opportunity",
      lens: "opportunities",
      topicId: ctx.topic.id,
      runId: ctx.runId,
      now: ctx.now,
      title,
      summary: guardSummary(idea.why, guard),
      body: {
        kind: "opportunity",
        topic: guardText(idea.topic, guard, SHORT_FIELD_MAX) || ctx.topic.name,
        hook,
        format: guardText(idea.format, guard, SHORT_FIELD_MAX),
        audience: guardText(idea.audience, guard, SHORT_FIELD_MAX),
        why,
        original_angle: originalAngle,
        evidence: cited,
      },
      level: "signal",
      noveltyKey: themeKey(title),
    });
    if (built) drafts.push(built);
  }
  const notes: string[] = [];
  if (copied > 0) notes.push(`${copied} ${copied === 1 ? "idea reused" : "ideas reused"} a post's wording and ${copied === 1 ? "was" : "were"} dropped.`);
  if (unsupported > 0) notes.push(`${unsupported} ${unsupported === 1 ? "idea cited" : "ideas cited"} no proven or emerging post and ${unsupported === 1 ? "was" : "were"} dropped.`);
  return { drafts, evidenceCount: pool.length, costUsd, note: notes.length > 0 ? notes.join(" ") : null };
}
