import "server-only";
import { getLatestBaseline, isBaselineFresh, recomputeBaseline } from "@/lib/corpus/baselines";
import { getCreators } from "@/lib/corpus/creators";
import { ingestOutcome } from "@/lib/corpus/ingest";
import { listCreatorPosts } from "@/lib/corpus/posts";
import type { StoredBaseline } from "@/lib/corpus/types";
import { describeError, isRetryable, type ProviderError } from "@/lib/errors";
import { logEvent } from "@/lib/events";
import type { JobContext } from "@/lib/jobs/types";
import { callContextFor } from "@/lib/research/dispatch";
import { baselinesSettled, loadRun, loadRunCreators, recordProgress, settleRunCreator, type Run } from "@/lib/research/runs";
import { fetchTimeline, recordCallOutcome } from "@/lib/xai";
import { dayOf } from "./angles";
import { countJobCalls, enqueueEvaluate, errorCode, isAbort, isFatalProviderError, lookupFollowers, stepEnv, type StepEnv } from "./collect";

/**
 * A creator's usual results (`research.baseline`): the creator's own recent posts, read in order
 * (not their best), stored, and turned into a baseline that a promising post is compared with.
 * Timeline posts are context for the account — they are never attached to the run's evidence.
 */

/** Posts asked for per timeline request, and turns allowed (one search returns at most 10 posts). */
export const TIMELINE_POSTS = 20;
export const TIMELINE_TURNS = 5;
/** Posts younger than the minimum age that suggest a prolific account whose newest page is all too young. */
const YOUNG_PAGE = 5;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

export type BaselineSummary =
  | { reused: true; baselineId: string }
  | { done: true; reliability: string; pages: number; followers: boolean }
  | { failed: string }
  | { skipped: string };

/** Queue the re-evaluation once every creator of the run has been checked. */
export async function afterBaseline(runId: string): Promise<boolean> {
  if (!(await baselinesSettled(runId))) return false;
  const run = await loadRun(runId);
  if (!run || run.status !== "running" || run.phase !== "verifying") return false;
  await enqueueEvaluate(run, run.round, { reassess: true, baselinesUsed: run.strategy.baselinesUsed });
  return true;
}

type Page = { usable: boolean; reason: string | null; callId: string };

async function readTimeline(run: Run, ctx: JobContext, env: StepEnv, handle: string, today: string, sinceDays: number): Promise<Page> {
  const res = await fetchTimeline(callContextFor(run, ctx.job, ctx.signal), {
    model: env.policy.models.search,
    today,
    handle,
    sinceDays,
    maxPosts: TIMELINE_POSTS,
    maxTurns: TIMELINE_TURNS,
  });
  await recordProgress(run.id, { costUsd: res.costUsd });
  if (!res.data.usable) return { usable: false, reason: `unusable:${res.data.unusableReason ?? "unknown"}`, callId: res.callId };
  const stored = await ingestOutcome({
    outcome: res.data,
    callId: res.callId,
    source: "timeline",
    discoveredVia: "baseline",
    policy: env.policy,
    now: env.now,
    onlyHandle: handle,
    recordOutcome: recordCallOutcome,
  });
  return { usable: stored.stored, reason: stored.stored ? null : `discarded:${stored.discardReason ?? "unknown"}`, callId: res.callId };
}

/**
 * An account that posts many times a day: its newest page of posts was mostly too young to compare
 * (younger than the minimum age), so the baseline still lacks comparable posts.
 */
async function needsOlderPage(creatorId: string, baseline: StoredBaseline, ctx: JobContext, now: Date): Promise<boolean> {
  const rules = ctx.policy.qualification;
  if (baseline.baseline.reliability === "reliable" || baseline.baseline.sampleSize >= rules.baselineMinSample) return false;
  const young = await listCreatorPosts(creatorId, { since: new Date(now.getTime() - rules.baselineMinAgeHours * HOUR_MS), limit: TIMELINE_POSTS });
  return young.length >= YOUNG_PAGE;
}

/**
 * Check one creator of the run. The caller has checked that the run is running in phase "verifying".
 * Resumable: the provider requests this job already made in earlier attempts are counted from the
 * ledger, so a retry never pays for the same page twice.
 */
export async function runBaseline(run: Run, creatorId: string, ctx: JobContext, now: Date): Promise<BaselineSummary> {
  const env = stepEnv(ctx, run, now);
  const row = (await loadRunCreators(run.id)).find((c) => c.creatorId === creatorId);
  if (!row) return { skipped: "not_registered" };
  if (row.baselineStatus !== "pending" && row.baselineStatus !== "running") {
    await afterBaseline(run.id);
    return { skipped: "settled" };
  }
  if (row.baselineStatus === "pending") await settleRunCreator(run.id, creatorId, { status: "running" });

  const creator = (await getCreators([creatorId]))[0];
  if (!creator) {
    await settleRunCreator(run.id, creatorId, { status: "skipped" });
    await afterBaseline(run.id);
    return { skipped: "creator_unavailable" };
  }

  // A fresh, reliable baseline is reused without asking X again.
  const stored = await getLatestBaseline(creatorId);
  if (stored && stored.baseline.reliability === "reliable" && isBaselineFresh(stored, env.policy, now)) {
    await settleRunCreator(run.id, creatorId, { status: "reused", baselineId: stored.id });
    await afterBaseline(run.id);
    return { reused: true, baselineId: stored.id };
  }

  const done = await countJobCalls(ctx.job.id);
  const windowDays = ctx.policy.qualification.baselineWindowDays;
  let pages = done.get("baseline") ?? 0;
  let fatal: ProviderError | null = null;
  let baseline: StoredBaseline;

  if (pages === 0) {
    let page: Page;
    try {
      page = await readTimeline(run, ctx, env, creator.handle, env.today, windowDays);
    } catch (err) {
      if (isRetryable(err) && !ctx.isLastAttempt) throw err;
      await settleRunCreator(run.id, creatorId, { status: "failed" });
      await afterBaseline(run.id);
      if (isFatalProviderError(err)) throw err;
      return { failed: errorCode(err) };
    }
    if (!page.usable) {
      await settleRunCreator(run.id, creatorId, { status: "failed" });
      await afterBaseline(run.id);
      return { failed: page.reason ?? "unusable" };
    }
    pages = 1;
    baseline = await recomputeBaseline(creatorId, { policy: ctx.policy, now, providerCallId: page.callId });
  } else {
    baseline = await recomputeBaseline(creatorId, { policy: ctx.policy, now, providerCallId: null });
  }

  // Too few comparable posts because the newest page was all too young: ask for the page before it.
  if (pages === 1 && (await needsOlderPage(creatorId, baseline, ctx, now))) {
    const back = Math.max(Math.ceil(ctx.policy.qualification.baselineMinAgeHours / 24), 1);
    const until = dayOf(new Date(now.getTime() - back * DAY_MS));
    try {
      const page = await readTimeline(run, ctx, env, creator.handle, until, Math.max(windowDays - back, 1));
      pages = 2;
      if (page.usable) baseline = await recomputeBaseline(creatorId, { policy: ctx.policy, now, providerCallId: page.callId });
    } catch (err) {
      if (isAbort(err, ctx) && !ctx.isLastAttempt) throw err;
      if (isRetryable(err) && !ctx.isLastAttempt) throw err;
      if (isFatalProviderError(err)) fatal = err;
      else if (!isRetryable(err)) throw err;
      await logEvent("warn", "research.baseline", "Older posts of a creator could not be read", { runId: run.id, creatorId, error: describeError(err) }, "baseline_older_page_failed");
    }
  }

  // Creators whose history is read get their follower count too, when the timeline did not carry it.
  let followers = (await getCreators([creatorId]))[0]?.followers !== null;
  if (!followers && !fatal && (done.get("profile") ?? 0) === 0) {
    const looked = await lookupFollowers(run, ctx, env, [creatorId]);
    fatal = looked.fatal;
    followers = looked.creatorIds.length > 0;
  }

  // An insufficient baseline is a legitimate result: qualification then says "not enough history".
  await settleRunCreator(run.id, creatorId, { status: "done", baselineId: baseline.id });
  await afterBaseline(run.id);
  if (fatal) throw fatal;
  return { done: true, reliability: baseline.baseline.reliability, pages, followers };
}
