import "server-only";
import { assessPosts } from "@/lib/corpus/assess";
import { getCreators } from "@/lib/corpus/creators";
import { ingestOutcome } from "@/lib/corpus/ingest";
import { getPosts } from "@/lib/corpus/posts";
import type { LibraryPost } from "@/lib/corpus/types";
import { findReusableSearch } from "@/lib/corpus/searches";
import { describeError, isRetryable, ProviderError, RetryableError } from "@/lib/errors";
import { logEvent } from "@/lib/events";
import { isProvenExample } from "@/lib/intel/qualify";
import { evidenceWeight } from "@/lib/intel/select";
import type { Assessment } from "@/lib/intel/types";
import { validateCandidates } from "@/lib/intel/validate";
import type { JobContext } from "@/lib/jobs/types";
import { effectivePolicy, type Strategy } from "@/lib/research/context";
import { callContextFor, enqueueRunJob, isBackgroundRun, runJobKey } from "@/lib/research/dispatch";
import { loadRunEvidence } from "@/lib/research/evidence";
import { refundResearchAllowance } from "@/lib/research/allowance";
import {
  attachPosts,
  failRun,
  insertSearches,
  loadRun,
  loadRunPosts,
  loadSearches,
  recordProgress,
  saveRunPosts,
  transition,
  type Run,
  type RunPost,
  type RunSearch,
} from "@/lib/research/runs";
import type { RunPhase } from "@/lib/research/types";
import { depthFor, type Depth, type Policy } from "@/lib/settings/policy";
import { svc } from "@/lib/supabase/service";
import { fetchPosts, fetchProfile, recordCallOutcome, type SearchOutcome } from "@/lib/xai";
import type { PlannedAngle } from "./angles";
import { dayOf } from "./angles";
import { chooseConfirmations, confirmVerdict, isConfirmMarker, isFinalRejection, isOffTopicReason, REASON, type ConfirmVerdict } from "./memory";

/**
 * What the collection steps share: queuing the next step of a run, starting a round of searches,
 * looking up follower counts, confirming featured posts on a second read, and the hand-over to
 * writing (`finishCollection`), which recovery and the report writer rely on.
 */

/* ------------------------------------------------------------------------------------------------
 * Limits that are not (yet) operator settings
 * ---------------------------------------------------------------------------------------------- */

type DepthName = Run["depthName"];

/**
 * Featured proven examples confirmed by a second read, per run. Matches the most examples a report
 * features at each depth (12 × 0.7 / 1 / 1.4); background sweeps feature fewer. About $0.03 each.
 */
export const CONFIRM_LIMIT: Record<DepthName, number> = { quick: 8, standard: 12, deep: 17, background: 8 };
/** Follower-count lookups per run (creators of featured posts). About $0.03 each. */
export const FOLLOWER_LOOKUPS: Record<DepthName, number> = { quick: 6, standard: 12, deep: 18, background: 8 };

/**
 * The run's budgets for second checks and follower lookups: the operator's settings for its depth
 * (frozen into the run when it started), or the built-in values for runs started before those settings existed.
 */
export function runBudgets(run: Run, policy: Policy): { confirmReads: number; followerLookups: number } {
  const depth: Partial<Depth> = run.policy?.depth ?? depthFor(policy, run.depthName);
  const count = (value: unknown, fallback: number) => (typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : fallback);
  return {
    confirmReads: count(depth.confirmReads, CONFIRM_LIMIT[run.depthName]),
    followerLookups: count(depth.followerLookups, FOLLOWER_LOOKUPS[run.depthName]),
  };
}
/** Posts per re-read request (live-validated; one search returns at most 10 posts). */
export const REREAD_BATCH = 4;
export const REREAD_TURNS = 3;
/** Attempts of an evaluation step: a long evaluation continues in its next attempt instead of running out of time. */
export const EVALUATE_ATTEMPTS = 6;
/** Time a paid step may need. A step that has less left continues in the job's next attempt. */
export const STEP_MS = 75_000;
const LOOKUP_CONCURRENCY = 3;

/* ------------------------------------------------------------------------------------------------
 * Small shared helpers
 * ---------------------------------------------------------------------------------------------- */

export type StepEnv = { policy: Policy; now: Date; today: string };

/** The settings a step works with: the run's frozen settings over the live policy (see effectivePolicy). */
export function stepEnv(ctx: JobContext, run: Pick<Run, "policy">, now: Date): StepEnv {
  return { policy: effectivePolicy(ctx.policy, run.policy), now, today: dayOf(now) };
}

/** How the library records who brought a post in. */
export function discoveredVia(run: Pick<Run, "origin">): string {
  return isBackgroundRun(run) ? "sweep" : "research";
}

/** True when there is time for one more paid step in this attempt. */
export function hasTime(ctx: JobContext, needMs = STEP_MS): boolean {
  return ctx.remainingMs() >= needMs && !ctx.signal.aborted;
}

/** Stop this attempt so the step continues in the next one (all paid results are already stored). */
export function continueLater(step: string): RetryableError {
  return new RetryableError(`The ${step} step continues in its next attempt`, { code: "step_continues", delaySeconds: 2 });
}

export function isAbort(err: unknown, ctx: JobContext): boolean {
  return ctx.signal.aborted || (err instanceof ProviderError && err.kind === "aborted");
}

/** A provider error that no retry can fix (rejected request or key, exhausted credits). */
export function isFatalProviderError(err: unknown): err is ProviderError {
  return err instanceof ProviderError && !err.retryable;
}

export function errorCode(err: unknown): string {
  if (err instanceof ProviderError) return `provider_${err.kind}`;
  if (err instanceof Error && "code" in err && typeof (err as { code: unknown }).code === "string") return (err as { code: string }).code;
  return "error";
}

export function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Run `fn` over the items with at most `limit` running at once; resolves when all have settled. */
export async function pool<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const failures: unknown[] = [];
  const lanes = Array.from({ length: Math.min(Math.max(limit, 1), items.length) }, async () => {
    while (next < items.length && failures.length === 0) {
      const item = items[next++];
      try {
        await fn(item);
      } catch (error) {
        failures.push(error);
      }
    }
  });
  await Promise.all(lanes);
  if (failures.length > 0) throw failures[0];
}

/** Provider requests this run has made for one operation (any outcome). */
export async function countRunCalls(runId: string, operation: string): Promise<number> {
  const result = await svc().from("provider_calls").select("id", { count: "exact", head: true }).eq("run_id", runId).eq("operation", operation);
  if (result.error) throw new Error(`count provider requests: ${result.error.message}`);
  return result.count ?? 0;
}

/** Successful provider requests one job has made, by operation (survives the job's own retries). */
export async function countJobCalls(jobId: string): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const result = await svc().from("provider_calls").select("operation").eq("job_id", jobId).eq("status", "ok").limit(200);
  if (result.error) throw new Error(`load provider requests of a job: ${result.error.message}`);
  for (const row of result.data ?? []) out.set(row.operation, (out.get(row.operation) ?? 0) + 1);
  return out;
}

const RUN_FAILED_MESSAGE = "We couldn't finish this research. Please try again in a few minutes.";

/** Close a run as failed with a customer-safe message, and give the customer's allowance back. */
export async function failCollection(run: Run, code: string, message: string = RUN_FAILED_MESSAGE, now: Date = new Date()): Promise<boolean> {
  const failed = await failRun(run.id, { code, message });
  if (failed && run.userId) await refundResearchAllowance(run, now);
  if (failed) await logEvent("warn", "research.collect", "A research run could not be completed", { runId: run.id, code }, code);
  return failed;
}

/* ------------------------------------------------------------------------------------------------
 * Queuing the steps of a run
 * ---------------------------------------------------------------------------------------------- */

export async function enqueueEvaluate(run: Run, round: number, opts: { reassess?: boolean; baselinesUsed?: number } = {}): Promise<void> {
  const payload = opts.reassess ? { runId: run.id, round, reassess: true } : { runId: run.id, round };
  await enqueueRunJob(run, "research.evaluate", payload, {
    dedupeKey: runJobKey.evaluate(run.id, round, opts.baselinesUsed ?? run.strategy.baselinesUsed),
    maxAttempts: EVALUATE_ATTEMPTS,
  });
}

export async function enqueueSearch(run: Run, search: Pick<RunSearch, "id" | "angle">): Promise<void> {
  await enqueueRunJob(run, "research.search", { runId: run.id, searchId: search.id }, { dedupeKey: runJobKey.search(run.id, search.id), lens: search.angle.lens });
}

export async function enqueueBaseline(run: Run, creatorId: string): Promise<void> {
  await enqueueRunJob(run, "research.baseline", { runId: run.id, creatorId }, { dedupeKey: runJobKey.baseline(run.id, creatorId) });
}

/**
 * Queue the work of a round: one search job per angle still to run, or the evaluation when every
 * angle is settled. `includeRunning` also re-queues angles whose job died mid-way (recovery).
 * Returns how many jobs were queued.
 */
export async function fanOutRound(run: Run, round: number, opts: { includeRunning?: boolean } = {}): Promise<number> {
  const searches = await loadSearches(run.id, round);
  const open = searches.filter((s) => s.status === "queued" || (opts.includeRunning && s.status === "running"));
  for (const search of open) await enqueueSearch(run, search);
  if (open.length > 0) return open.length;
  if (searches.some((s) => s.status === "queued" || s.status === "running")) return 0;
  await enqueueEvaluate(run, round);
  return 1;
}

/**
 * Store the angles of a round. An angle whose identical search ran recently (within
 * `cache.searchReuseHours`) is stored as "reused" and its posts are attached instead of searching again.
 */
export async function startRoundSearches(run: Run, round: number, planned: readonly PlannedAngle[], env: StepEnv): Promise<RunSearch[]> {
  if (planned.length === 0) return [];
  const reuse = new Map<string, string[]>();
  for (const item of planned) {
    const hit = await findReusableSearch(item.fingerprint, env.policy.cache.searchReuseHours, env.now);
    if (hit) reuse.set(item.fingerprint, hit.postIds);
  }
  const rows = await insertSearches(
    run.id,
    round,
    planned.map((item) => {
      const hit = reuse.get(item.fingerprint);
      return {
        angle: item.angle,
        fingerprint: item.fingerprint,
        status: hit ? ("reused" as const) : ("queued" as const),
        candidates: hit ? hit.length : null,
        notes: hit ? "An identical search ran recently; its posts were used." : null,
      };
    }),
  );
  const attach = rows.flatMap((row) =>
    row.status === "reused" && row.fingerprint ? (reuse.get(row.fingerprint) ?? []).map((postId) => ({ postId, source: "live" as const, round, searchId: row.id })) : [],
  );
  if (attach.length > 0) await attachPosts(run.id, attach);
  return rows;
}

/** Customer-facing lines for a round's angles: the group header and one line per angle. */
export async function recordRoundProgress(run: Run, round: number, searches: readonly RunSearch[]): Promise<void> {
  const count = searches.length;
  await recordProgress(run.id, {
    step: { key: `search:${round}`, label: `Searching X from ${count} ${count === 1 ? "angle" : "angles"}`, status: "active" },
  });
  for (const search of searches) {
    const reused = search.status === "reused";
    await recordProgress(run.id, {
      step: {
        key: `angle:${round}:${search.angle.key}`,
        label: search.angle.purpose,
        status: reused ? "done" : "active",
        detail: reused ? `Used a recent identical search · ${search.candidates ?? 0} posts` : null,
      },
    });
  }
}

/* ------------------------------------------------------------------------------------------------
 * Hand-over to writing
 * ---------------------------------------------------------------------------------------------- */

/**
 * End collection: move the run to "writing" and queue the step that uses the evidence —
 * `sweep.finish` for background sweeps, `research.synthesize` for everything else.
 *
 * `from` is the phase the run is expected to be in (default "evaluating"); `strategy`, when given,
 * is saved in the same change (for example a stop reason). Safe to call twice: when the run is
 * already in "writing", the job is queued again under the same dedupe key. Returns false when the
 * run is no longer running or is in another phase.
 */
export async function finishCollection(run: Run, opts: { from?: RunPhase[]; strategy?: Strategy } = {}): Promise<boolean> {
  const from = opts.from ?? ["evaluating"];
  const moved = await transition(run.id, { phases: from }, { phase: "writing", patch: opts.strategy ? { strategy: opts.strategy } : undefined });
  if (!moved) {
    const current = await loadRun(run.id);
    if (!current || current.status !== "running" || current.phase !== "writing") return false;
  }
  await recordProgress(run.id, {
    step: { key: "write", label: run.mission ? "Summarising what was found" : "Writing your report", status: "active" },
  });
  if (run.mission) await enqueueRunJob(run, "sweep.finish", { runId: run.id }, { dedupeKey: runJobKey.sweepFinish(run.id) });
  else await enqueueRunJob(run, "research.synthesize", { runId: run.id }, { dedupeKey: runJobKey.write(run.id) });
  return true;
}

/* ------------------------------------------------------------------------------------------------
 * Qualification of a run's on-topic posts
 * ---------------------------------------------------------------------------------------------- */

/** On-topic, judged, not set aside for good: the posts the qualification engine measures. */
export function isAssessable(row: RunPost, minRelevance: number): boolean {
  if (row.relevance === null || row.relevance < minRelevance) return false;
  return !isOffTopicReason(row.rejectReason) && !isFinalRejection(row.rejectReason);
}

/** The role and reason a post gets from its assessment, keeping confirmation markers. */
export function roleFor(row: RunPost, assessment: Pick<Assessment, "classification" | "flags">, investigated: boolean): Pick<RunPost, "role" | "rejectReason"> {
  const keep = isConfirmMarker(row.rejectReason) ? row.rejectReason : null;
  if (assessment.classification === "unqualified") {
    return investigated ? { role: "example", rejectReason: REASON.askedAbout } : { role: "rejected", rejectReason: REASON.lowReach };
  }
  if (isProvenExample(assessment) || assessment.classification === "emerging") return { role: "example", rejectReason: keep };
  return { role: "discussion", rejectReason: keep };
}

/**
 * Measure the run's on-topic posts with the LIVE qualification rules, store the results on the
 * posts (assessPosts) and snapshot class and role on the run's evidence rows.
 * `onlyPostIds` limits the work to some posts (after follower lookups or a confirming read).
 */
export async function qualifyRunPosts(run: Run, ctx: JobContext, env: StepEnv, opts: { onlyPostIds?: ReadonlySet<string> } = {}): Promise<Map<string, Assessment>> {
  const investigated = run.strategy.investigation?.postId ?? null;
  const rows = (await loadRunPosts(run.id)).filter((row) => {
    if (opts.onlyPostIds && !opts.onlyPostIds.has(row.postId)) return false;
    if (row.postId === investigated) return row.relevance !== null && !isFinalRejection(row.rejectReason);
    return isAssessable(row, env.policy.sources.minRelevance);
  });
  if (rows.length === 0) return new Map();
  const assessments = await assessPosts(
    rows.map((r) => r.postId),
    { topicId: run.topicId, policy: ctx.policy, now: env.now },
  );
  const changed: RunPost[] = [];
  for (const row of rows) {
    const assessment = assessments.get(row.postId);
    const next: RunPost = assessment
      ? { ...row, classification: assessment.classification, ...roleFor(row, assessment, row.postId === investigated) }
      : { ...row, role: "rejected", rejectReason: REASON.unavailable };
    if (next.role !== row.role || next.rejectReason !== row.rejectReason || next.classification !== row.classification) changed.push(next);
  }
  if (changed.length > 0) await saveRunPosts(changed);
  return assessments;
}

/* ------------------------------------------------------------------------------------------------
 * Follower counts of featured creators
 * ---------------------------------------------------------------------------------------------- */

export type LookupResult = { attempted: number; costUsd: number; creatorIds: string[]; fatal: ProviderError | null };

/**
 * Look up the follower counts of these creators (in order) with one profile request each, within
 * the run's lookup budget. Search results never carry follower counts, and whether a post is proven
 * can depend on its author's size. Best effort: a failed lookup is logged and skipped. A request
 * that no retry can fix stops the lookups and is returned as `fatal`.
 */
export async function lookupFollowers(run: Run, ctx: JobContext, env: StepEnv, creatorIds: readonly string[]): Promise<LookupResult> {
  const result: LookupResult = { attempted: 0, costUsd: 0, creatorIds: [], fatal: null };
  if (creatorIds.length === 0) return result;
  const left = runBudgets(run, ctx.policy).followerLookups - (await countRunCalls(run.id, "profile"));
  if (left <= 0) return result;
  const creators = await getCreators(creatorIds.slice(0, left));
  const callCtx = callContextFor(run, ctx.job, ctx.signal);

  await pool(creators, LOOKUP_CONCURRENCY, async (creator) => {
    if (result.fatal || !hasTime(ctx, STEP_MS / 2)) return;
    result.attempted += 1;
    try {
      const res = await fetchProfile(callCtx, { model: env.policy.models.search, today: env.today, handle: creator.handle });
      result.costUsd += res.costUsd;
      await recordProgress(run.id, { costUsd: res.costUsd });
      const stored = await ingestOutcome({
        outcome: res.data,
        callId: res.callId,
        source: "profile",
        discoveredVia: discoveredVia(run),
        policy: env.policy,
        now: env.now,
        onlyHandle: creator.handle,
        topicId: run.topicId,
        recordOutcome: recordCallOutcome,
      });
      if (stored.stored) result.creatorIds.push(creator.id);
    } catch (err) {
      if (isAbort(err, ctx)) throw err;
      if (isFatalProviderError(err)) {
        result.fatal ??= err;
        return;
      }
      if (!isRetryable(err)) throw err;
      await logEvent("warn", "research.collect", "A follower count could not be looked up", { runId: run.id, creatorId: creator.id, error: describeError(err) }, "follower_lookup_failed");
    }
  });
  return result;
}

/* ------------------------------------------------------------------------------------------------
 * Confirming re-read of featured posts
 * ---------------------------------------------------------------------------------------------- */

export type ConfirmResult = {
  checked: number;
  confirmed: number;
  removed: number;
  notReturned: number;
  costUsd: number;
  /** A request no retry can fix stopped the step. */
  fatal: ProviderError | null;
  /** True when every featured example was checked (or the run's budget for this was used up). */
  complete: boolean;
};

const CONFIRM_PASSES = 3;

function filterOutcome(outcome: SearchOutcome, keep: (platformPostId: string, handle: string) => boolean, now: Date): SearchOutcome {
  const candidates = outcome.candidates.filter((candidate) => {
    const checked = validateCandidates([candidate], { citations: outcome.citations, requireCitations: false, now });
    const post = checked.accepted[0];
    return post !== undefined && keep(post.platformPostId, post.handle);
  });
  return { ...outcome, candidates };
}

/**
 * Read every post the report may feature as a proven example once more, by its id alone, and keep
 * it only when the author is the same and the text or the numbers agree. A post that disagrees is
 * set aside for this run (reason "confirm_mismatch") and the operator is told; a post the second
 * read did not return is kept (marker "confirm_not_returned"). Confirmed readings are stored as new
 * observations, which earns the post the "Confirmed on a second check" label.
 *
 * Resumable: outcomes are stored on the run's evidence rows after each request, so a retry only
 * reads what is left. When a removal lets another example move up, it is checked too (up to the
 * run's budget).
 */
export async function confirmFeatured(run: Run, ctx: JobContext, env: StepEnv): Promise<ConfirmResult> {
  const result: ConfirmResult = { checked: 0, confirmed: 0, removed: 0, notReturned: 0, costUsd: 0, fatal: null, complete: false };
  const limit = runBudgets(run, ctx.policy).confirmReads;
  if (limit === 0) return { ...result, complete: true };
  const budget = limit + Math.max(Math.floor(limit / 3), 1);
  const callCtx = callContextFor(run, ctx.job, ctx.signal);
  const smallAccount = ctx.policy.qualification.smallAccountFollowers;

  for (let pass = 0; pass < CONFIRM_PASSES; pass++) {
    const rows = await loadRunPosts(run.id);
    const byPost = new Map(rows.map((r) => [r.postId, r]));
    const used = rows.filter((r) => isConfirmMarker(r.rejectReason) || r.rejectReason === REASON.mismatch).length;
    const remaining = budget - used;
    const evidence = await loadRunEvidence(run.id, { minRelevance: env.policy.sources.minRelevance });
    const proven = evidence.filter((row) => isProvenExample(row.assessment));
    const order = chooseConfirmations(
      proven.map((row) => ({
        postId: row.id,
        creatorKey: row.creatorKey,
        weight: evidenceWeight(row),
        smallAccount: row.assessment.flags.smallAccount || (row.post.followers !== null && row.post.followers < smallAccount),
      })),
      { limit, maxPerCreator: env.policy.sources.maxExamplesPerCreator, first: run.strategy.investigation?.postId ?? null },
    );
    const todo = order.filter((id) => !isConfirmMarker(byPost.get(id)?.rejectReason));
    if (todo.length === 0 || remaining <= 0) {
      result.complete = true;
      return result;
    }
    const posts = new Map(proven.map((row) => [row.id, row.post]));
    let removedThisPass = 0;

    for (const batch of chunk(todo.slice(0, remaining), REREAD_BATCH)) {
      if (!hasTime(ctx)) {
        if (ctx.isLastAttempt) return result;
        throw continueLater("confirm");
      }
      const items = batch.map((id) => posts.get(id)).filter((p): p is NonNullable<typeof p> => p !== undefined);
      let outcome: SearchOutcome | null = null;
      let callId: string | null = null;
      try {
        const res = await fetchPosts(callCtx, {
          model: env.policy.models.search,
          today: env.today,
          // No handle: the post is fetched by its id alone, so a wrong author cannot be echoed back.
          posts: items.map((p) => ({ id: p.platformPostId, url: p.url, handle: null })),
          maxTurns: REREAD_TURNS,
        });
        result.costUsd += res.costUsd;
        await recordProgress(run.id, { costUsd: res.costUsd });
        outcome = res.data;
        callId = res.callId;
      } catch (err) {
        if (isAbort(err, ctx)) throw err;
        if (isFatalProviderError(err)) {
          result.fatal = err;
          return result;
        }
        if (!isRetryable(err)) throw err;
        if (!ctx.isLastAttempt) throw err;
        await logEvent("warn", "research.collect", "Featured posts could not be read a second time", { runId: run.id, posts: items.length, error: describeError(err) }, "confirm_failed");
      }

      const seen = new Map<string, { handle: string; text: string; likes: number | null; views: number | null }>();
      if (outcome?.usable) {
        const checked = validateCandidates(outcome.candidates, { citations: outcome.citations, requireCitations: false, now: env.now });
        for (const p of checked.accepted) seen.set(p.platformPostId, { handle: p.handle, text: p.text, likes: p.metrics.likes, views: p.metrics.views });
      }
      const verdicts = new Map<string, ConfirmVerdict>();
      const changed: RunPost[] = [];
      for (const post of items) {
        const row = byPost.get(post.id);
        if (!row) continue;
        const again = seen.get(post.platformPostId);
        const verdict = confirmVerdict(
          { handle: post.handle, text: post.text, metrics: { likes: post.metrics.likes, views: post.metrics.views } },
          again ? { handle: again.handle, text: again.text, metrics: { likes: again.likes, views: again.views } } : null,
        );
        verdicts.set(post.platformPostId, verdict);
        result.checked += 1;
        if (verdict === "confirmed") {
          result.confirmed += 1;
          changed.push({ ...row, rejectReason: REASON.confirmed });
        } else if (verdict === "not_returned") {
          result.notReturned += 1;
          changed.push({ ...row, rejectReason: REASON.notReturned });
        } else {
          result.removed += 1;
          removedThisPass += 1;
          changed.push({ ...row, role: "rejected", rejectReason: REASON.mismatch });
          await logEvent(
            "warn",
            "research.collect",
            "A featured post did not match on a second read and was set aside",
            { runId: run.id, postId: post.id, reason: verdict },
            "confirm_mismatch",
          );
        }
      }
      // Only readings that agreed are stored: a reading that disagreed is not trusted with the post's numbers.
      if (outcome && callId && [...verdicts.values()].includes("confirmed")) {
        const kept = filterOutcome(outcome, (id) => verdicts.get(id) === "confirmed", env.now);
        if (kept.candidates.length > 0) {
          await ingestOutcome({
            outcome: kept,
            callId,
            source: "thread",
            discoveredVia: discoveredVia(run),
            policy: env.policy,
            now: env.now,
            topicId: run.topicId,
            recordOutcome: recordCallOutcome,
          });
        }
      }
      if (changed.length > 0) await saveRunPosts(changed);
      for (const row of changed) byPost.set(row.postId, row);
    }
    if (removedThisPass === 0) {
      result.complete = true;
      return result;
    }
  }
  result.complete = true;
  return result;
}

/** Library posts of a run's evidence rows, by id (active posts only). */
export async function postsOf(rows: readonly Pick<RunPost, "postId">[]): Promise<Map<string, LibraryPost>> {
  const posts = await getPosts(rows.map((r) => r.postId));
  return new Map(posts.map((p) => [p.id, p]));
}
