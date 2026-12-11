import "server-only";
import { isLensKey, normaliseLenses } from "@/lib/agents/lens-map";
import { runLens, type LensRunResult } from "@/lib/agents/lenses";
import { advanceSweep, lensFinished, loadLensAgents } from "@/lib/agents/sweep";
import { getTopic } from "@/lib/corpus";
import { AppError, ProviderError, describeError, isRetryable } from "@/lib/errors";
import { logEvent } from "@/lib/events";
import { finishAgentRun, markAgentRun, startAgentRun } from "@/lib/jobs/scheduler";
import type { JobHandler } from "@/lib/jobs/types";
import { callContextFor } from "@/lib/research/dispatch";
import { loadRun, recordProgress } from "@/lib/research/runs";
import { svc, unwrap } from "@/lib/supabase/service";
import type { LensKey } from "@/lib/xai/types";

/**
 * "lens.analyze": one research lens over one swept topic, with its run history.
 *
 * Whatever the outcome, the pass is recorded (topic_lens_state: when the lens is due again, with
 * backoff after empty passes) and the sweep is moved on. The one exception is a retryable failure
 * before the last attempt: it is rethrown before anything is recorded, so the job simply runs again.
 */

const NOTE_MAX = 300;

const STEP_LABEL: Record<LensKey, string> = {
  standouts: "Picking standout posts",
  momentum: "Tracking what is rising",
  voices: "Listening to the audience",
  debates: "Following debates",
  creators: "Finding creators to watch",
  patterns: "Finding what keeps working",
  opportunities: "Writing content ideas",
};

function lensProgressKey(lens: string): string {
  return `lens:${lens}`;
}

/** Operator-facing description of a failure (sweeps carry no customer text). */
function failureText(err: unknown): string {
  if (err instanceof AppError) return `${err.code}: ${err.message}`.slice(0, 500);
  return describeError(err).slice(0, 500);
}

async function recordPass(topicId: string, lens: string, runId: string, produced: number, intervalMinutes: number, now: Date): Promise<string | null> {
  return unwrap(
    await svc().rpc("record_lens_pass", {
      p_topic: topicId,
      p_lens: lens,
      p_run: runId,
      p_yield: Math.max(0, Math.floor(produced)),
      p_interval_minutes: intervalMinutes,
      p_now: now.toISOString(),
    }),
    "record lens pass",
  );
}

function summaryOf(result: LensRunResult): Record<string, unknown> {
  return {
    evidence: result.evidenceCount,
    proposed: result.proposed,
    findings_new: result.created,
    findings_updated: result.confirmed,
    suppressed: result.suppressed,
    rejected: result.rejected,
    note: result.note ? result.note.slice(0, NOTE_MAX) : null,
    final: true,
  };
}

export const handle: JobHandler<"lens.analyze"> = async (payload, ctx) => {
  const now = new Date();
  if (!isLensKey(payload.lens)) return { skipped: "unknown_lens" };
  const lens = payload.lens;

  const run = await loadRun(payload.runId);
  if (!run || run.origin !== "agent" || !run.mission || run.status !== "running" || run.phase !== "writing") return { skipped: "run_not_open" };
  const missionTopic = run.topicId ?? run.mission.topic_id;
  if (missionTopic !== payload.topicId) return { skipped: "wrong_topic" };
  if (!normaliseLenses(run.mission.lenses).includes(lens)) return { skipped: "lens_not_in_sweep" };

  // A repeated job (retry after a crash, or a duplicate) must not analyse twice.
  if (await lensFinished(run.id, lens)) {
    await advanceSweep(run.id, now);
    return { skipped: "already_done" };
  }

  const refs = { topicId: missionTopic, runId: run.id };
  const agent = (await loadLensAgents([lens])).get(lens);
  if (!agent || !agent.enabled) {
    await markAgentRun(lens, "skipped", { final: true, note: "This lens is switched off." }, 0, null, refs);
    await advanceSweep(run.id, now);
    return { skipped: "lens_switched_off" };
  }
  const topic = await getTopic(missionTopic);
  if (!topic) {
    await markAgentRun(lens, "skipped", { final: true, note: "The topic no longer exists." }, 0, null, refs);
    await advanceSweep(run.id, now);
    return { skipped: "topic_not_found" };
  }

  const agentRunId = await startAgentRun(lens, { topicId: topic.id, runId: run.id });
  let spent = 0;
  const lensCtx = {
    topic,
    runId: run.id,
    policy: ctx.policy,
    now,
    call: callContextFor(run, ctx.job, ctx.signal, lens),
    signal: ctx.signal,
    onCost: (usd: number) => {
      if (Number.isFinite(usd) && usd > 0) spent += usd;
    },
  };

  let result: LensRunResult;
  try {
    result = await runLens(lens, lensCtx);
  } catch (err) {
    if (spent > 0) await recordProgress(run.id, { costUsd: spent });
    if (isRetryable(err) && !ctx.isLastAttempt) {
      await finishAgentRun(agentRunId, "error", { final: false, note: "Will try again." }, spent, failureText(err));
      throw err;
    }
    // Out of attempts, or a failure that repeating cannot fix: record an empty pass so the sweep can finish.
    await recordPass(topic.id, lens, run.id, 0, agent.intervalMinutes, now);
    await finishAgentRun(agentRunId, "error", { evidence: null, findings_new: 0, findings_updated: 0, note: "The analysis could not be completed.", final: true }, spent, failureText(err));
    await recordProgress(run.id, { step: { key: lensProgressKey(lens), label: STEP_LABEL[lens], status: "failed", detail: null } });
    await logEvent("warn", "agents", "A research lens could not finish", { lens, runId: run.id, topicId: topic.id, error: failureText(err) }, "lens_failed");
    await advanceSweep(run.id, now);
    // Billing or a rejected key must reach the worker, which pauses paid background work.
    if (err instanceof ProviderError && !err.retryable) throw err;
    return { lens, failed: true };
  }

  const produced = result.created + result.confirmed;
  const nextDue = await recordPass(topic.id, lens, run.id, produced, agent.intervalMinutes, now);
  const summary = summaryOf(result);
  await finishAgentRun(agentRunId, produced > 0 ? "ok" : "empty", summary, spent);
  await recordProgress(run.id, {
    costUsd: spent,
    step: {
      key: lensProgressKey(lens),
      label: STEP_LABEL[lens],
      status: "done",
      detail: `${result.created} new, ${result.confirmed} confirmed`,
    },
  });
  const { state } = await advanceSweep(run.id, now);
  return { lens, ...summary, costUsd: spent, nextDueAt: nextDue, sweep: state };
};
