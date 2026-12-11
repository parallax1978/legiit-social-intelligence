import "server-only";
import { ingestOutcome } from "@/lib/corpus/ingest";
import { getPostByPlatformId, getPosts } from "@/lib/corpus/posts";
import { describeError, isRetryable, type ProviderError } from "@/lib/errors";
import { logEvent } from "@/lib/events";
import { canonicalPostUrl } from "@/lib/intel/snowflake";
import { validateCandidates } from "@/lib/intel/validate";
import type { JobContext } from "@/lib/jobs/types";
import type { Depth } from "@/lib/settings/policy";
import type { Strategy } from "@/lib/research/context";
import { callContextFor } from "@/lib/research/dispatch";
import { attachPosts, patchRun, recordProgress, type Run, type RunPost } from "@/lib/research/runs";
import { fetchPosts, recordCallOutcome, type SearchOutcome } from "@/lib/xai";
import { chunk, continueLater, discoveredVia, hasTime, isAbort, isAssessable, isFatalProviderError, REREAD_BATCH, REREAD_TURNS, type StepEnv } from "./collect";
import { knownInteractions, orderMeasureCandidates } from "./memory";

/**
 * Numbers the search did not show (docs/RESEARCH_ENGINE.md §3.3 step 2), and the post a customer
 * asked about when the searches did not bring it back.
 *
 * A search often returns a post without its view count. Before anything is judged on reach, the
 * best on-topic posts without views are read again by id, a few per request. Every post read is
 * remembered in strategy.measured (whether the read succeeded or not), so a retry or a later round
 * never pays for the same post twice, and the run's budget (depth.metricChecks) holds.
 */

/** Requests per evaluation: the rest waits for the next evaluation, within the run's budget. */
export const MEASURE_BATCHES_PER_EVALUATION = 2;
/** Marker kept in strategy.measured for the direct read of an investigated post (by its X id). */
export const INVESTIGATION_MARK = "x:";

export type MeasureResult = {
  strategy: Strategy;
  read: number;
  costUsd: number;
  /**
   * A request no retry can fix (rejected request or key, exhausted credits) stopped the step. The
   * caller finishes its own step first and then rethrows it, so the run never stalls on a best-effort read.
   */
  fatal: ProviderError | null;
};

/** Keep only readings of the posts asked for, written by the author the library knows. */
function onlyExpected(outcome: SearchOutcome, expected: ReadonlyMap<string, string | null>, now: Date): SearchOutcome {
  const candidates = outcome.candidates.filter((candidate) => {
    const post = validateCandidates([candidate], { citations: outcome.citations, requireCitations: false, now }).accepted[0];
    if (!post || !expected.has(post.platformPostId)) return false;
    const handle = expected.get(post.platformPostId);
    return handle === null || handle === undefined || handle.toLowerCase() === post.handle.toLowerCase();
  });
  return { ...outcome, candidates };
}

/**
 * Read again on-topic posts of the run whose view count is unknown. Best effort: a failed or
 * unusable read is logged and the step goes on without those numbers. A request that no retry can
 * fix ends the step and is returned as `fatal` for the caller to rethrow once the run has moved on;
 * a request cut off because the job's time is up is rethrown at once. Either way the batch counts
 * as attempted, so it is never paid for twice. Returns the updated strategy.
 */
export async function measureMissingNumbers(run: Run, rows: readonly RunPost[], ctx: JobContext, env: StepEnv, depth: Depth, strategy: Strategy): Promise<MeasureResult> {
  const result: MeasureResult = { strategy, read: 0, costUsd: 0, fatal: null };
  const budget = depth.metricChecks - strategy.measured.length;
  if (budget <= 0) return result;

  const measured = new Set(strategy.measured);
  const onTopic = rows.filter((row) => isAssessable(row, env.policy.sources.minRelevance) && !measured.has(row.postId));
  if (onTopic.length === 0) return result;
  const relevance = new Map(onTopic.map((row) => [row.postId, row.relevance ?? 0]));
  const posts = (await getPosts(onTopic.map((row) => row.postId))).filter((post) => post.metrics.views === null);
  const byId = new Map(posts.map((post) => [post.id, post]));
  const ordered = orderMeasureCandidates(
    posts.map((post) => ({ postId: post.id, interactions: knownInteractions(post.metrics), relevance: relevance.get(post.id) ?? 0, postedAt: post.postedAt })),
  );
  const take = ordered.slice(0, Math.min(budget, REREAD_BATCH * MEASURE_BATCHES_PER_EVALUATION));
  const callCtx = callContextFor(run, ctx.job, ctx.signal);
  // Attempted, successful or not: never paid for twice.
  const remember = async (batch: readonly { postId: string }[]) => {
    result.strategy = { ...result.strategy, measured: [...result.strategy.measured, ...batch.map((c) => c.postId)].slice(-400) };
    await patchRun(run.id, { strategy: result.strategy });
  };

  for (const batch of chunk(take, REREAD_BATCH)) {
    if (!hasTime(ctx)) {
      if (ctx.isLastAttempt) break;
      throw continueLater("measure");
    }
    const items = batch.map((c) => byId.get(c.postId)).filter((p): p is NonNullable<typeof p> => p !== undefined);
    try {
      const res = await fetchPosts(callCtx, {
        model: env.policy.models.search,
        today: env.today,
        posts: items.map((p) => ({ id: p.platformPostId, url: p.url, handle: p.handle })),
        maxTurns: REREAD_TURNS,
      });
      result.costUsd += res.costUsd;
      await recordProgress(run.id, { costUsd: res.costUsd });
      if (res.data.usable) {
        const expected = new Map(items.map((p) => [p.platformPostId, p.handle] as const));
        const kept = onlyExpected(res.data, expected, env.now);
        if (kept.candidates.length > 0) {
          await ingestOutcome({
            outcome: kept,
            callId: res.callId,
            source: "thread",
            discoveredVia: discoveredVia(run),
            policy: env.policy,
            now: env.now,
            topicId: run.topicId,
            recordOutcome: recordCallOutcome,
          });
        }
      } else {
        await logEvent("warn", "research.measure", "Posts read again for their numbers came back unusable", { runId: run.id, posts: items.length, reason: res.data.unusableReason }, "measure_unusable");
      }
    } catch (err) {
      if (isAbort(err, ctx)) {
        // The job's time is up and the request may already have been paid for.
        await remember(batch);
        throw err;
      }
      if (isFatalProviderError(err)) result.fatal = err;
      else if (!isRetryable(err)) throw err;
      await logEvent("warn", "research.measure", "Posts could not be read again for their numbers", { runId: run.id, posts: items.length, error: describeError(err) }, "measure_failed");
    }
    await remember(batch);
    result.read += items.length;
    if (result.fatal) break;
  }
  return result;
}

/**
 * post_investigation: make sure the post the customer asked about is part of the run. A post the
 * library holds is attached; one it does not hold is read once by its id (at most once per run).
 * Returns the strategy with the post's library id and creator filled in when known, and a request
 * no retry can fix as `fatal` (the read is then not tried again; the caller rethrows it once the run
 * has moved on, so the run does not stall).
 */
export async function ensureInvestigatedPost(run: Run, ctx: JobContext, env: StepEnv, strategy: Strategy): Promise<{ strategy: Strategy; fatal: ProviderError | null }> {
  const investigation = strategy.investigation;
  if (!investigation?.platformPostId) return { strategy, fatal: null };
  const platformPostId = investigation.platformPostId;
  let fatal: ProviderError | null = null;

  let post = investigation.postId ? ((await getPosts([investigation.postId]))[0] ?? null) : null;
  post ??= await getPostByPlatformId(platformPostId);
  const mark = `${INVESTIGATION_MARK}${platformPostId}`;
  let changed = false;

  if (!post && !strategy.measured.includes(mark) && hasTime(ctx)) {
    try {
      const res = await fetchPosts(callContextFor(run, ctx.job, ctx.signal), {
        model: env.policy.models.search,
        today: env.today,
        posts: [{ id: platformPostId, url: canonicalPostUrl(null, platformPostId), handle: null }],
        maxTurns: REREAD_TURNS,
      });
      await recordProgress(run.id, { costUsd: res.costUsd });
      if (res.data.usable) {
        const kept = onlyExpected(res.data, new Map([[platformPostId, null]]), env.now);
        if (kept.candidates.length > 0) {
          await ingestOutcome({
            outcome: kept,
            callId: res.callId,
            source: "thread",
            discoveredVia: discoveredVia(run),
            policy: env.policy,
            now: env.now,
            topicId: run.topicId,
            recordOutcome: recordCallOutcome,
          });
        }
      }
    } catch (err) {
      if (isAbort(err, ctx)) throw err;
      if (isRetryable(err) && !ctx.isLastAttempt) throw err;
      await logEvent("warn", "research.measure", "The post asked about could not be read", { runId: run.id, error: describeError(err) }, "investigation_read_failed");
      if (isFatalProviderError(err)) fatal = err;
      else if (!isRetryable(err)) {
        await patchRun(run.id, { strategy: { ...strategy, measured: [...strategy.measured, mark].slice(-400) } });
        throw err;
      }
    }
    strategy = { ...strategy, measured: [...strategy.measured, mark].slice(-400) };
    changed = true;
    post = await getPostByPlatformId(platformPostId);
  }

  if (post) {
    await attachPosts(run.id, [{ postId: post.id, source: post.firstSeenAt.getTime() >= (run.startedAt ?? run.createdAt).getTime() ? "live" : "library", round: run.round }]);
    if (investigation.postId !== post.id || investigation.creatorId !== post.creatorId) {
      strategy = { ...strategy, investigation: { platformPostId, postId: post.id, creatorId: post.creatorId } };
      changed = true;
    }
  }
  if (changed) await patchRun(run.id, { strategy });
  return { strategy, fatal };
}
