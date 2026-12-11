import "server-only";
import { ingestOutcome } from "@/lib/corpus/ingest";
import { fingerprintSearch, recordSearch } from "@/lib/corpus/searches";
import { isRetryable } from "@/lib/errors";
import type { JobContext } from "@/lib/jobs/types";
import { callContextFor } from "@/lib/research/dispatch";
import { attachPosts, recordProgress, roundSettled, settleSearch, type Run, type RunSearch } from "@/lib/research/runs";
import { depthFor } from "@/lib/settings/policy";
import { recordCallOutcome, searchPosts } from "@/lib/xai";
import { angleSearchSpec, clampDates, dayStart } from "./angles";
import { discoveredVia, enqueueEvaluate, errorCode, stepEnv } from "./collect";

/**
 * One search angle (`research.search`): one live X search, validated and stored, its posts attached
 * to the run. A failed angle never fails the run; the strategist is told it failed.
 */

export type SearchSummary =
  | { searched: true; found: number; newPosts: number; attached: number }
  | { failed: string }
  | { skipped: string };

/** Queue the evaluation once every angle of the round has settled. Concurrent finishers share one job. */
export async function afterAngle(run: Run, round: number): Promise<boolean> {
  if (!(await roundSettled(run.id, round))) return false;
  await enqueueEvaluate(run, round);
  return true;
}

async function settleFailed(run: Run, search: RunSearch, reason: string): Promise<void> {
  await settleSearch(search.id, { status: "failed", error: reason.slice(0, 120) });
  await recordProgress(run.id, {
    step: { key: `angle:${search.round}:${search.angle.key}`, label: search.angle.purpose, status: "failed", detail: "This search did not return usable results" },
  });
}

/**
 * Run one claimed angle. The caller has checked that the run is running, in phase "searching", in
 * the angle's round, and has claimed the angle.
 */
export async function runSearch(run: Run, search: RunSearch, ctx: JobContext, now: Date): Promise<SearchSummary> {
  const env = stepEnv(ctx, run, now);
  const depth = run.policy?.depth ?? depthFor(ctx.policy, run.depthName);
  const round = search.round;
  const angle = search.angle;

  if (run.stats.posts_seen >= env.policy.collection.maxPostsPerRun) {
    await settleSearch(search.id, { status: "skipped", error: "collection_ceiling" });
    await recordProgress(run.id, {
      step: { key: `angle:${round}:${angle.key}`, label: angle.purpose, status: "skipped", detail: "Enough posts collected for this research" },
    });
    await afterAngle(run, round);
    return { skipped: "collection_ceiling" };
  }
  if (!run.brief) {
    await settleFailed(run, search, "no_brief");
    await afterAngle(run, round);
    return { failed: "no_brief" };
  }

  const dates = clampDates(angle.from_date, angle.to_date, { today: env.today, windowDays: run.brief.window_days });
  let res: Awaited<ReturnType<typeof searchPosts>>;
  try {
    res = await searchPosts(callContextFor(run, ctx.job, ctx.signal, angle.lens), {
      model: env.policy.models.search,
      today: env.today,
      brief: { objective: run.brief.objective, topic: run.brief.topic, relevance: run.brief.relevance, language: run.brief.language },
      angle,
      fromDate: dates.from,
      toDate: dates.to,
      maxTurns: depth.maxTurnsPerSearch,
      maxPosts: depth.postsPerSearch,
    });
  } catch (err) {
    if (isRetryable(err)) {
      if (!ctx.isLastAttempt) throw err;
      await settleFailed(run, search, errorCode(err));
      await afterAngle(run, round);
      return { failed: errorCode(err) };
    }
    // Cannot succeed by repeating it: the angle fails, and the job records the error (billing pauses).
    await settleFailed(run, search, errorCode(err));
    await afterAngle(run, round);
    throw err;
  }
  // The request is paid for: its cost is recorded before anything else can fail.
  await recordProgress(run.id, { costUsd: res.costUsd });

  const outcome = res.data;
  const ingest = await ingestOutcome({
    outcome,
    callId: res.callId,
    source: "search",
    discoveredVia: discoveredVia(run),
    policy: env.policy,
    now,
    notBefore: dayStart(dates.from),
    topicId: run.topicId,
    recordOutcome: recordCallOutcome,
  });
  const fetched = outcome.postsFetched ?? outcome.candidates.length;

  if (!outcome.usable || !ingest.stored) {
    const reason = !outcome.usable ? `unusable:${outcome.unusableReason ?? "unknown"}` : `discarded:${ingest.discardReason ?? "unknown"}`;
    await settleSearch(search.id, { status: "failed", providerCallId: res.callId, candidates: fetched, newPosts: 0, notes: outcome.notes, leads: outcome.leads, error: reason });
    await recordProgress(run.id, {
      add: { searches: 1, posts_seen: fetched },
      step: { key: `angle:${round}:${angle.key}`, label: angle.purpose, status: "failed", detail: "This search did not return usable results" },
    });
    await afterAngle(run, round);
    return { failed: reason };
  }

  const attached = await attachPosts(
    run.id,
    ingest.postIds.map((postId) => ({ postId, source: "live" as const, round, searchId: search.id })),
  );
  // The shared search ledger: what was searched and found — never the customer's question.
  await recordSearch(
    {
      fingerprint: search.fingerprint ?? fingerprintSearch(angleSearchSpec(angle, run.topicId)),
      kind: "discovery",
      topicId: run.topicId,
      params: {
        intent: angle.intent,
        queries: angle.queries,
        from: dates.from,
        to: dates.to,
        allow_handles: angle.allow_handles,
        exclude_handles: angle.exclude_handles,
      },
      postIds: ingest.postIds,
      providerCallId: res.callId,
      candidates: ingest.candidates,
      newPosts: ingest.newPostIds.length,
    },
    { now },
  );
  await settleSearch(search.id, {
    status: "done",
    providerCallId: res.callId,
    candidates: fetched,
    newPosts: ingest.newPostIds.length,
    notes: outcome.notes,
    leads: outcome.leads,
  });
  const found = ingest.postIds.length;
  await recordProgress(run.id, {
    add: { searches: 1, posts_seen: fetched, posts_new: ingest.newPostIds.length },
    step: { key: `angle:${round}:${angle.key}`, label: angle.purpose, status: "done", detail: `${found} ${found === 1 ? "post" : "posts"}` },
  });
  await afterAngle(run, round);
  return { searched: true, found, newPosts: ingest.newPostIds.length, attached };
}
