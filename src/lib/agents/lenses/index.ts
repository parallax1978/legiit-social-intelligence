import "server-only";
import { logEvent } from "@/lib/events";
import { upsertFinding } from "@/lib/feed/store";
import type { LensKey } from "@/lib/xai/types";
import { analyse as creators } from "./creators";
import { analyse as debates } from "./debates";
import { analyse as momentum } from "./momentum";
import { analyse as opportunities } from "./opportunities";
import { analyse as patterns } from "./patterns";
import { draftProblem, type LensContext, type LensOutcome } from "./shared";
import { analyse as standouts } from "./standouts";
import { analyse as voices } from "./voices";

export type { LensContext, LensOutcome } from "./shared";

/**
 * Running one research lens over one topic: the lens reads the topic's evidence and proposes
 * findings, every proposal is checked once more against the contract, and what passes is stored
 * with upsertFinding — which keeps one row per idea (a re-discovery confirms the existing finding).
 */

const ANALYSERS: Record<LensKey, (ctx: LensContext) => Promise<LensOutcome>> = {
  standouts,
  momentum,
  voices,
  debates,
  creators,
  patterns,
  opportunities,
};

export type LensRunResult = {
  lens: LensKey;
  evidenceCount: number;
  /** Findings the lens proposed. */
  proposed: number;
  /** New ideas stored. */
  created: number;
  /** Existing findings confirmed and refreshed. */
  confirmed: number;
  /** Ideas an operator has hidden: left as they are. */
  suppressed: number;
  /** Proposals that failed the final check (or repeated another proposal of the same pass). */
  rejected: number;
  costUsd: number;
  note: string | null;
  findingIds: string[];
};

export async function runLens(lens: LensKey, ctx: LensContext): Promise<LensRunResult> {
  const outcome = await ANALYSERS[lens](ctx);
  const result: LensRunResult = {
    lens,
    evidenceCount: outcome.evidenceCount,
    proposed: outcome.drafts.length,
    created: 0,
    confirmed: 0,
    suppressed: 0,
    rejected: 0,
    costUsd: outcome.costUsd,
    note: outcome.note,
    findingIds: [],
  };

  const seen = new Set<string>();
  const problems: string[] = [];
  for (const draft of outcome.drafts) {
    const problem = draftProblem(draft, lens, ctx.topic.id);
    const identity = `${draft.kind}|${draft.noveltyKey}`;
    if (problem || seen.has(identity)) {
      result.rejected++;
      problems.push(problem ?? "repeated_in_pass");
      continue;
    }
    seen.add(identity);
    const stored = await upsertFinding(draft, ctx.now);
    if (stored.suppressed) result.suppressed++;
    else if (stored.created) result.created++;
    else result.confirmed++;
    if (!result.findingIds.includes(stored.id)) result.findingIds.push(stored.id);
  }

  if (problems.length > 0) {
    // Codes only: never the drafts' text.
    await logEvent("warn", "agents", "A research lens proposed findings that were not stored", { lens, topicId: ctx.topic.id, runId: ctx.runId, problems }, "lens_draft_rejected");
  }
  return result;
}
