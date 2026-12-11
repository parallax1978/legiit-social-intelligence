import "server-only";
import { getLatestBaseline, isBaselineFresh } from "@/lib/corpus/baselines";
import { getCreators } from "@/lib/corpus/creators";
import { setTopicRelevance, type TopicRelevanceItem } from "@/lib/corpus/posts";
import { fingerprintSearch } from "@/lib/corpus/searches";
import { FatalError, isRetryable, type ProviderError } from "@/lib/errors";
import { missionIntents } from "@/lib/agents/lens-map";
import { isProvenExample } from "@/lib/intel/qualify";
import { evidenceWeight } from "@/lib/intel/select";
import type { Classification } from "@/lib/intel/types";
import type { JobContext } from "@/lib/jobs/types";
import type { Strategy } from "@/lib/research/context";
import { callContextFor } from "@/lib/research/dispatch";
import { loadRunEvidence, summarizeEvidence, type EvidenceRow, type EvidenceSummary } from "@/lib/research/evidence";
import {
  addRunCreators,
  loadRunCreators,
  loadRunPosts,
  loadSearches,
  patchRun,
  recordProgress,
  saveRunPosts,
  setSearchYield,
  transition,
  type Run,
  type RunCreator,
  type RunPost,
  type RunSearch,
} from "@/lib/research/runs";
import { evaluateSufficiency, type SufficiencyDecision } from "@/lib/research/sufficiency";
import type { Brief, RunStats } from "@/lib/research/types";
import { depthFor, type Depth } from "@/lib/settings/policy";
import { judgeRelevance, planRefinement, type RelevanceJudgement } from "@/lib/xai";
import { angleSearchSpec, oneLine, sanitizeAngles } from "./angles";
import {
  confirmFeatured,
  continueLater,
  enqueueBaseline,
  failCollection,
  fanOutRound,
  finishCollection,
  hasTime,
  isAssessable,
  isFatalProviderError,
  lookupFollowers,
  postsOf,
  qualifyRunPosts,
  recordRoundProgress,
  startRoundSearches,
  stepEnv,
  type ConfirmResult,
  type StepEnv,
} from "./collect";
import { ensureInvestigatedPost, INVESTIGATION_MARK, measureMissingNumbers } from "./measure";
import {
  buildAngleMemory,
  chooseFollowerLookups,
  chooseVerifyCreators,
  isFinalRejection,
  isOffTopicReason,
  offTopicReason,
  perRoundYield,
  REASON,
} from "./memory";

/**
 * Evaluation of a round (`research.evaluate`): judge relevance, fill in missing numbers, measure
 * with the shared qualification engine, look up the follower counts of featured creators, count,
 * and decide — compare creators with their usual results, search again from new angles, or hand the
 * evidence over for writing (after confirming the featured examples on a second read).
 *
 * Every paid step stores its result before the next one starts, so an evaluation that is retried
 * (or continues in its next attempt) only does what is left.
 */

/** Posts per relevance request (live-validated). */
export const RELEVANCE_BATCH = 20;
/** Characters of a post's text the relevance judge sees. */
const RELEVANCE_TEXT = 1500;
const RELEVANCE_FAILED = "We couldn't check which posts are really about your question, so we stopped this research. Please try again in a few minutes.";
const QUALIFIED_CLASSES: ReadonlySet<Classification> = new Set(["verified_outlier", "high_performer", "emerging", "discussion"]);
/** Background lenses that use creators' usual results. Sweeps for other lenses never pay for them. */
const VERIFY_LENSES = new Set(["creators", "standouts"]);

export type EvaluateSummary =
  | { action: "verify"; round: number; creators: number }
  | { action: "refine"; round: number; angles: number }
  | { action: "synthesize"; round: number; proven: number; confirmed: number; removed: number }
  | { failed: string }
  | { skipped: string };

/* ------------------------------------------------------------------------------------------------
 * a) Relevance
 * ---------------------------------------------------------------------------------------------- */

type JudgeResult = { judged: number; costUsd: number };

function cleanJudgement(j: RelevanceJudgement | undefined): { relevance: number; reason: string; kind: string | null } | null {
  if (!j || typeof j.relevance !== "number" || !Number.isFinite(j.relevance)) return null;
  return {
    relevance: Math.round(Math.min(Math.max(j.relevance, 0), 1) * 1000) / 1000,
    reason: oneLine(j.reason, 300),
    kind: typeof j.off_topic_kind === "string" && j.off_topic_kind.trim() ? oneLine(j.off_topic_kind, 60) : null,
  };
}

/**
 * Judge every post of the run that has no judgement yet, text only, in batches of 20. Each batch is
 * stored at once. A post the judge skips is asked about once more, then set aside as "not_judged".
 */
async function judgeRunPosts(run: Run, brief: Brief, ctx: JobContext, env: StepEnv): Promise<JudgeResult> {
  const result: JudgeResult = { judged: 0, costUsd: 0 };
  const min = env.policy.sources.minRelevance;
  const pending = (await loadRunPosts(run.id)).filter((row) => row.relevance === null && row.role !== "rejected");
  if (pending.length === 0) return result;

  const posts = await postsOf(pending);
  const settled: RunPost[] = [];
  const queue: { row: RunPost; text: string }[] = [];
  for (const row of pending) {
    const post = posts.get(row.postId);
    if (!post) settled.push({ ...row, role: "rejected", rejectReason: REASON.unavailable });
    else if (!post.text.trim()) settled.push({ ...row, role: "rejected", rejectReason: REASON.noText });
    else queue.push({ row, text: post.text.slice(0, RELEVANCE_TEXT) });
  }
  if (settled.length > 0) await saveRunPosts(settled);

  const callCtx = callContextFor(run, ctx.job, ctx.signal);
  const missed = new Map<string, number>();
  while (queue.length > 0) {
    if (!hasTime(ctx)) {
      if (ctx.isLastAttempt) throw new FatalError("There was not enough time to judge relevance", { code: "relevance_timeout" });
      throw continueLater("relevance");
    }
    const batch = queue.splice(0, RELEVANCE_BATCH);
    const aliased = batch.map((item, i) => ({ ...item, alias: `P${i + 1}` }));
    const res = await judgeRelevance(callCtx, {
      model: env.policy.models.relevance,
      objective: brief.objective,
      topic: brief.topic,
      relevance: brief.relevance,
      posts: aliased.map((item) => ({ alias: item.alias, text: item.text })),
    });
    result.costUsd += res.costUsd;
    await recordProgress(run.id, { costUsd: res.costUsd });

    const byAlias = new Map<string, RelevanceJudgement>();
    for (const j of res.data.judgements ?? []) if (typeof j?.alias === "string" && !byAlias.has(j.alias.trim())) byAlias.set(j.alias.trim(), j);
    const updated: RunPost[] = [];
    const links: TopicRelevanceItem[] = [];
    for (const item of aliased) {
      const verdict = cleanJudgement(byAlias.get(item.alias));
      if (!verdict) {
        const misses = (missed.get(item.row.postId) ?? 0) + 1;
        missed.set(item.row.postId, misses);
        if (misses >= 2) updated.push({ ...item.row, role: "rejected", rejectReason: REASON.notJudged });
        else queue.push({ row: item.row, text: item.text });
        continue;
      }
      const onTopic = verdict.relevance >= min;
      updated.push({
        ...item.row,
        relevance: verdict.relevance,
        relevanceReason: verdict.reason || null,
        role: onTopic ? item.row.role : "rejected",
        rejectReason: onTopic ? item.row.rejectReason : offTopicReason(verdict.kind),
      });
      result.judged += 1;
      if (run.topicId) {
        // A sweep remembers every judgement with its reason. Customer research shares only on-topic
        // posts and never the judge's wording, which could echo a private question.
        if (run.mission) links.push({ postId: item.row.postId, topicId: run.topicId, relevance: verdict.relevance, reason: verdict.reason || null });
        else if (onTopic) links.push({ postId: item.row.postId, topicId: run.topicId, relevance: verdict.relevance, reason: null });
      }
    }
    if (updated.length > 0) await saveRunPosts(updated);
    if (links.length > 0) await setTopicRelevance(links, { now: env.now });
  }
  return result;
}

/* ------------------------------------------------------------------------------------------------
 * d) Tally
 * ---------------------------------------------------------------------------------------------- */

type Tally = {
  rows: RunPost[];
  searches: RunSearch[];
  creators: RunCreator[];
  evidence: EvidenceRow[];
  summary: EvidenceSummary;
  stats: Partial<RunStats>;
};

async function tally(run: Run, env: StepEnv): Promise<Tally> {
  const min = env.policy.sources.minRelevance;
  const [rows, searches, creators, evidence] = await Promise.all([
    loadRunPosts(run.id),
    loadSearches(run.id),
    loadRunCreators(run.id),
    loadRunEvidence(run.id, { minRelevance: min }),
  ]);
  const summary = summarizeEvidence(evidence);
  const paid = searches.filter((s) => s.providerCallId !== null && s.status !== "reused");
  const stats: Partial<RunStats> = {
    searches: paid.length,
    searches_reused: searches.filter((s) => s.status === "reused").length,
    posts_seen: paid.reduce((sum, s) => sum + (s.candidates ?? 0), 0),
    posts_new: paid.reduce((sum, s) => sum + (s.newPosts ?? 0), 0),
    from_library: rows.filter((r) => r.source === "library").length,
    relevant: rows.filter((r) => isAssessable(r, min)).length,
    rejected_off_topic: rows.filter((r) => isOffTopicReason(r.rejectReason)).length,
    rejected_integrity: rows.filter((r) => r.rejectReason === REASON.mismatch || r.rejectReason === REASON.unavailable).length,
    breakouts: summary.tally.byClass.verified_outlier,
    high_performers: summary.tally.byClass.high_performer,
    emerging: summary.tally.byClass.emerging,
    discussions: summary.tally.byClass.discussion,
    proven: summary.tally.proven,
    proven_creators: summary.tally.provenCreators,
    creators: summary.creators,
    baselines: creators.filter((c) => c.baselineStatus === "done" || c.baselineStatus === "reused").length,
    rounds: run.round,
  };
  await recordProgress(run.id, { set: stats });
  return { rows, searches, creators, evidence, summary, stats };
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function measureLine(t: Tally, extra: { measured: number; confirm: ConfirmResult | null }): string {
  const c = t.summary.tally.byClass;
  const parts = [`${plural(c.verified_outlier, "breakout", "breakouts")}, ${plural(c.high_performer, "high performer", "high performers")}, ${c.emerging} emerging`];
  if (extra.measured > 0) parts.push(`read ${plural(extra.measured, "post", "posts")} again for their numbers`);
  if (extra.confirm && extra.confirm.checked > 0) {
    const removed = extra.confirm.removed > 0 ? `, ${extra.confirm.removed} set aside` : "";
    parts.push(`${plural(extra.confirm.checked, "featured post", "featured posts")} checked a second time${removed}`);
  }
  const noViews = t.evidence.filter((r) => r.post.metrics.views === null).length;
  if (noViews > 0) parts.push(`${plural(noViews, "relevant post", "relevant posts")} had no visible numbers`);
  return parts.join("; ");
}

/** Customer-facing lines for the round: what was read and what was measured. */
async function recordRoundLines(run: Run, brief: Brief, t: Tally, env: StepEnv, extra: { measured: number; confirm: ConfirmResult | null; reassess: boolean }): Promise<void> {
  const round = run.round;
  const roundSearches = t.searches.filter((s) => s.round === round);
  if (!extra.reassess && roundSearches.length > 0) {
    const done = roundSearches.filter((s) => s.status === "done").length;
    const reused = roundSearches.filter((s) => s.status === "reused").length;
    const failed = roundSearches.length - done - reused;
    const detail = [`${done} searched`, reused > 0 ? `${reused} reused from a recent identical search` : "", failed > 0 ? `${failed} without usable results` : ""].filter(Boolean).join(", ");
    await recordProgress(run.id, {
      step: { key: `search:${round}`, label: `Searching X from ${plural(roundSearches.length, "angle", "angles")}`, status: "done", detail },
    });
  }
  const inRound = t.rows.filter((r) => (r.round === round || (round === 1 && r.round === 0)) && (r.relevance !== null || r.role === "rejected"));
  const onTopic = inRound.filter((r) => isAssessable(r, env.policy.sources.minRelevance)).length;
  await recordProgress(run.id, {
    step: {
      key: `read:${round}`,
      label: `Reading ${plural(inRound.length, "post", "posts")} to check they are really about ${brief.topic.name}`,
      status: "done",
      detail: `${onTopic} on topic, ${inRound.length - onTopic} set aside`,
    },
  });
  await recordProgress(run.id, { step: { key: `measure:${round}`, label: "Measuring performance", status: "done", detail: measureLine(t, extra) } });
}

/* ------------------------------------------------------------------------------------------------
 * e) Decision
 * ---------------------------------------------------------------------------------------------- */

type Investigation = { postFound: boolean; baselineSettled: boolean; creatorId: string | null };

async function investigationState(strategy: Strategy, t: Tally, env: StepEnv): Promise<Investigation | undefined> {
  const inv = strategy.investigation;
  if (!inv) return undefined;
  const postFound = inv.postId !== null && t.rows.some((r) => r.postId === inv.postId);
  if (!postFound || !inv.creatorId) return { postFound, baselineSettled: postFound && !inv.creatorId, creatorId: inv.creatorId };
  const row = t.creators.find((c) => c.creatorId === inv.creatorId);
  if (row) return { postFound, baselineSettled: row.baselineStatus !== "pending" && row.baselineStatus !== "running", creatorId: inv.creatorId };
  const stored = await getLatestBaseline(inv.creatorId);
  const settled = stored !== null && stored.baseline.reliability === "reliable" && isBaselineFresh(stored, env.policy, env.now);
  return { postFound, baselineSettled: settled, creatorId: inv.creatorId };
}

function decide(run: Run, brief: Brief, depth: Depth, env: StepEnv, t: Tally, strategy: Strategy, investigation: Investigation | undefined, baselinesUsed: number): SufficiencyDecision {
  return evaluateSufficiency({
    mode: brief.mode,
    depthName: run.depthName,
    depth,
    sources: env.policy.sources,
    tally: t.summary.tally,
    signalCreators: t.summary.signalCreators,
    discussionCreators: t.summary.discussionCreators,
    round: run.round,
    postsFetched: t.stats.posts_seen ?? run.stats.posts_seen,
    maxPostsPerRun: env.policy.collection.maxPostsPerRun,
    baselinesUsed,
    provenByRound: strategy.provenByRound,
    relevantByRound: strategy.relevantByRound,
    investigation: brief.mode === "post_investigation" ? { postFound: investigation?.postFound ?? false, baselineSettled: investigation?.baselineSettled ?? false } : undefined,
  });
}

function lastDecision(d: SufficiencyDecision, action: "verify" | "refine" | "synthesize" = d.action): Strategy["lastDecision"] {
  return { action, sufficient: d.sufficient, reasons: d.reasons, gaps: d.gaps };
}

/** Creators to compare with their usual results now (empty when none can be checked). */
function verifyCreators(run: Run, ctx: JobContext, t: Tally, decision: SufficiencyDecision, investigation: Investigation | undefined, depth: Depth): string[] {
  const checked = new Set(t.creators.map((c) => c.creatorId));
  const budget = Math.max(depth.baselineChecks - t.creators.length, 0);
  let limit = Math.min(decision.action === "verify" ? decision.verifyCount : 0, budget);
  if (run.mission) {
    if (!run.mission.lenses.some((lens) => VERIFY_LENSES.has(lens))) return [];
    limit = Math.min(limit, Math.max(ctx.policy.discovery.baselinesPerSweep - t.creators.length, 0));
  }
  const ids = chooseVerifyCreators(
    t.evidence.map((row) => ({ creatorId: row.post.creatorId, score: row.assessment.score, needsBaseline: row.assessment.flags.needsBaseline })),
    { exclude: checked, limit },
  );
  // The creator of a post the customer asked about is always compared when it can be.
  const inv = investigation;
  if (inv?.postFound && !inv.baselineSettled && inv.creatorId && !checked.has(inv.creatorId) && budget > 0) {
    return [inv.creatorId, ...ids.filter((id) => id !== inv.creatorId)].slice(0, Math.max(limit, 1));
  }
  return ids;
}

/** The machine reason a run stops before its targets are met. */
function stopReasonOf(d: SufficiencyDecision): string | null {
  if (d.sufficient) return null;
  for (const reason of ["round_limit", "collection_ceiling", "diminishing_returns"]) if (d.reasons.includes(reason)) return reason;
  return "targets_not_met";
}

/* ------------------------------------------------------------------------------------------------
 * The step
 * ---------------------------------------------------------------------------------------------- */

/** Follower counts of the creators behind featured posts, then their posts measured again. */
async function followFeatured(run: Run, ctx: JobContext, env: StepEnv): Promise<ProviderError | null> {
  const min = env.policy.sources.minRelevance;
  const rows = (await loadRunPosts(run.id)).filter((r) => r.role === "example" && isAssessable(r, min));
  if (rows.length === 0) return null;
  const evidence = await loadRunEvidence(run.id, { minRelevance: min });
  const featured = evidence.filter((row) => row.judged?.role === "example");
  // A creator whose history this run reads (or has read) gets its follower count from that step;
  // one whose stored history was reused, or whose read failed, is looked up here like any other.
  const checked = new Set(
    (await loadRunCreators(run.id)).filter((c) => c.baselineStatus === "pending" || c.baselineStatus === "running" || c.baselineStatus === "done").map((c) => c.creatorId),
  );
  const known = new Map((await getCreators([...new Set(featured.map((r) => r.post.creatorId))])).map((c) => [c.id, c.followers !== null]));
  const order = chooseFollowerLookups(
    featured.map((row) => ({ creatorId: row.post.creatorId, weight: evidenceWeight(row), followersKnown: known.get(row.post.creatorId) ?? true })),
    { exclude: checked, limit: 1000 },
  );
  if (order.length === 0) return null;
  const looked = await lookupFollowers(run, ctx, env, order);
  if (looked.creatorIds.length > 0) {
    const updated = new Set(looked.creatorIds);
    const ids = new Set(evidence.filter((row) => updated.has(row.post.creatorId)).map((row) => row.id));
    if (ids.size > 0) await qualifyRunPosts(run, ctx, env, { onlyPostIds: ids });
  }
  return looked.fatal;
}

/** Hand the evidence over for writing after confirming the featured examples. */
async function synthesize(
  run: Run,
  brief: Brief,
  depth: Depth,
  ctx: JobContext,
  env: StepEnv,
  counted: Tally,
  strategy: Strategy,
  decision: SufficiencyDecision,
  measured: number,
  fatal: ProviderError | null,
): Promise<EvaluateSummary> {
  let next: Strategy = { ...strategy, stopReason: strategy.stopReason ?? stopReasonOf(decision), lastDecision: lastDecision(decision, "synthesize") };
  let current: Run = { ...run, strategy: next };
  // Stored before the confirming reads: if they continue in the job's next attempt, that attempt
  // resumes this hand-over instead of deciding again (see evaluateRun).
  await patchRun(run.id, { strategy: next });
  const confirm = await confirmFeatured(current, ctx, env);
  let proven = counted.summary.tally.proven;
  if (confirm.checked > 0) {
    // Confirmed readings are new observations, and removals change the picture: measure and count again.
    await qualifyRunPosts(current, ctx, env);
    const t = await tally(current, env);
    const investigation = await investigationState(next, t, env);
    const after = decide(current, brief, depth, env, t, next, investigation, t.creators.length);
    next = { ...next, stopReason: next.stopReason ?? stopReasonOf(after), lastDecision: lastDecision(after, "synthesize") };
    current = { ...run, strategy: next };
    await recordProgress(run.id, { step: { key: `measure:${run.round}`, label: "Measuring performance", status: "done", detail: measureLine(t, { measured, confirm }) } });
    proven = t.summary.tally.proven;
  }
  const handed = await finishCollection(current, { strategy: next });
  if (confirm.fatal) throw confirm.fatal;
  if (fatal) throw fatal;
  if (!handed) return { skipped: "phase_changed" };
  return { action: "synthesize", round: run.round, proven, confirmed: confirm.confirmed, removed: confirm.removed };
}

/** Plan and queue the next round, or return null when the strategist has nothing new to try. */
async function refine(run: Run, brief: Brief, depth: Depth, ctx: JobContext, env: StepEnv, t: Tally, strategy: Strategy, decision: SufficiencyDecision): Promise<{ summary: EvaluateSummary } | { stop: string; fatal: ProviderError | null }> {
  const nextRound = run.round + 1;
  let next: Strategy = { ...strategy, lastDecision: lastDecision(decision, "refine") };
  let searches = await loadSearches(run.id, nextRound);

  if (searches.length === 0) {
    if (!hasTime(ctx)) {
      if (ctx.isLastAttempt) return { stop: "time_limit", fatal: null };
      throw continueLater("refine");
    }
    const posts = await postsOf(t.rows);
    const memory = buildAngleMemory(
      t.searches.map((s) => ({ id: s.id, round: s.round, angle: s.angle, status: s.status, leads: s.leads, notes: s.notes })),
      t.rows.map((r) => {
        const row = t.evidence.find((e) => e.id === r.postId);
        return {
          searchId: r.searchId,
          handle: posts.get(r.postId)?.handle ?? "",
          relevance: r.relevance,
          role: r.role,
          rejectReason: r.rejectReason,
          classification: r.classification,
          proven: row ? isProvenExample(row.assessment) : false,
        };
      }),
      { minRelevance: env.policy.sources.minRelevance },
    );
    let res: Awaited<ReturnType<typeof planRefinement>>;
    try {
      res = await planRefinement(callContextFor(run, ctx.job, ctx.signal), {
        model: env.policy.models.planner,
        today: env.today,
        brief,
        maxAngles: depth.refinementAngles,
        memory,
        gaps: decision.gaps,
        tally: {
          relevant: t.stats.relevant ?? 0,
          proven: t.summary.tally.proven,
          provenCreators: t.summary.tally.provenCreators,
          emerging: t.summary.tally.byClass.emerging,
          discussions: t.summary.tally.byClass.discussion,
        },
        roundsLeft: Math.max(depth.maxRounds - run.round, 0),
      });
    } catch (err) {
      if (isRetryable(err) && !ctx.isLastAttempt) throw err;
      return { stop: "refine_failed", fatal: isFatalProviderError(err) ? err : null };
    }
    await recordProgress(run.id, { costUsd: res.costUsd });
    const planned = sanitizeAngles(Array.isArray(res.data.angles) ? res.data.angles : [], {
      today: env.today,
      windowDays: brief.window_days,
      maxAngles: depth.refinementAngles,
      question: run.mission ? null : run.question,
      lensByIntent: run.mission ? missionIntents(run.mission.lenses).lensByIntent : null,
      fingerprint: (angle) => fingerprintSearch(angleSearchSpec(angle, run.topicId)),
      takenKeys: t.searches.map((s) => s.angle.key),
      takenFingerprints: t.searches.map((s) => s.fingerprint).filter((f): f is string => f !== null),
    });
    if (res.data.stop || planned.length === 0) {
      return { stop: oneLine(res.data.stop_reason, 300) || "no_new_approach", fatal: null };
    }
    const diagnosis = oneLine(res.data.diagnosis, 600) || "The searches so far found too little, so the next ones try different angles.";
    if (!next.diagnoses.some((d) => d.round === nextRound)) next = { ...next, diagnoses: [...next.diagnoses, { round: nextRound, text: diagnosis }] };
    await patchRun(run.id, { strategy: next });
    await recordProgress(run.id, { step: { key: `refine:${nextRound}`, label: "Looking again", status: "done", detail: diagnosis } });
    searches = await startRoundSearches({ ...run, strategy: next }, nextRound, planned, env);
  }

  const moved = await transition(run.id, { phases: ["evaluating"], round: run.round }, { phase: "searching", round: nextRound, patch: { strategy: next } });
  if (!moved) return { summary: { skipped: "phase_changed" } };
  const current: Run = { ...run, round: nextRound, phase: "searching", strategy: next };
  await recordRoundProgress(current, nextRound, searches);
  await fanOutRound(current, nextRound);
  return { summary: { action: "refine", round: nextRound, angles: searches.length } };
}

/**
 * Evaluate the run's current round. The caller has moved the run to "evaluating" (or found it
 * there on a retry). `reassess` = after baseline checks: numbers are not read again.
 */
export async function evaluateRun(run: Run, payload: { round: number; reassess?: boolean }, ctx: JobContext, now: Date): Promise<EvaluateSummary> {
  const env = stepEnv(ctx, run, now);
  const depth = run.policy?.depth ?? depthFor(ctx.policy, run.depthName);
  const brief = run.brief;
  if (!brief) {
    await failCollection(run, "plan_missing", undefined, now);
    return { failed: "plan_missing" };
  }
  const reassess = payload.reassess === true;
  // An earlier attempt of this evaluation already decided to hand over (see synthesize).
  const resuming = run.strategy.lastDecision?.action === "synthesize";
  let strategy = run.strategy;
  // A request no retry can fix, met by a best-effort step: rethrown once the run has moved on.
  let fatal: ProviderError | null = null;

  // The post a customer asked about is part of the evidence before anything is judged.
  if (!reassess && brief.mode === "post_investigation") {
    const found = await ensureInvestigatedPost(run, ctx, env, strategy);
    strategy = found.strategy;
    fatal = found.fatal;
  }
  let current: Run = { ...run, strategy };

  // a) Relevance — required: the run never continues on posts nobody checked.
  try {
    await judgeRunPosts(current, brief, ctx, env);
  } catch (err) {
    if (isRetryable(err) && !ctx.isLastAttempt) throw err;
    return relevanceUnavailable(current, ctx, env, err, fatal);
  }

  // b) Missing numbers (not after baseline checks: nothing new was searched; not again when
  // resuming a hand-over: this evaluation already had its share).
  if (!reassess && !resuming) {
    const m = await measureMissingNumbers(current, await loadRunPosts(run.id), ctx, env, depth, strategy);
    strategy = m.strategy;
    current = { ...run, strategy };
    fatal ??= m.fatal;
  }
  // Posts of this run read again for their numbers so far (any attempt, any round).
  const measured = strategy.measured.filter((id) => !id.startsWith(INVESTIGATION_MARK)).length;

  // c) Qualification with the live rules, then follower counts of featured creators.
  await qualifyRunPosts(current, ctx, env);
  if (hasTime(ctx)) {
    const followed = await followFeatured(current, ctx, env);
    fatal ??= followed;
  }

  // d) Count.
  const t = await tally(current, env);
  const yieldByRound = perRoundYield(
    t.evidence.map((row) => ({ round: row.judged?.round ?? 0, proven: isProvenExample(row.assessment) })),
    run.round,
  );
  strategy = { ...strategy, ...yieldByRound };
  const min = env.policy.sources.minRelevance;
  const roundSearches = t.searches.filter((s) => s.round === run.round);
  if (roundSearches.length > 0) {
    await setSearchYield(
      roundSearches.map((s) => {
        const own = t.rows.filter((r) => r.searchId === s.id && isAssessable(r, min));
        return {
          searchId: s.id,
          relevant: own.length,
          qualified: own.filter((r) => r.role !== "rejected" && r.classification !== null && QUALIFIED_CLASSES.has(r.classification)).length,
        };
      }),
    );
  }
  await recordRoundLines(current, brief, t, env, { measured, confirm: null, reassess });
  if (reassess) {
    const settled = t.creators.filter((c) => c.baselineStatus !== "pending" && c.baselineStatus !== "running").length;
    await recordProgress(run.id, {
      step: { key: `verify:${run.round}`, label: "Comparing with each creator's usual results", status: "done", detail: `${plural(settled, "creator", "creators")} profiled` },
    });
  }

  // e) Decide.
  const investigation = await investigationState(strategy, t, env);
  let decision = decide(current, brief, depth, env, t, strategy, investigation, t.creators.length);

  // An earlier attempt of this evaluation already decided to hand over and was interrupted while
  // confirming the featured posts: finish that hand-over, without deciding (or paying the
  // strategist) again.
  if (resuming) {
    return synthesize(current, brief, depth, ctx, env, t, strategy, { ...decision, action: "synthesize" }, measured, fatal);
  }

  const toVerify = verifyCreators(current, ctx, t, decision, investigation, depth);
  const leftover = t.creators.filter((c) => c.baselineStatus === "pending").map((c) => c.creatorId);
  if (toVerify.length > 0 || leftover.length > 0) {
    const added = await addRunCreators(run.id, toVerify);
    const check = [...new Set([...added, ...leftover])];
    if (check.length > 0) {
      const verifyDecision: SufficiencyDecision = decision.action === "verify" ? decision : { ...decision, action: "verify", verifyCount: check.length };
      strategy = { ...strategy, baselinesUsed: t.creators.length + added.length, lastDecision: lastDecision(verifyDecision, "verify") };
      const moved = await transition(run.id, { phases: ["evaluating"], round: run.round }, { phase: "verifying", patch: { strategy } });
      if (!moved) return { skipped: "phase_changed" };
      await recordProgress(run.id, {
        step: { key: `verify:${run.round}`, label: "Comparing with each creator's usual results", status: "active", detail: plural(check.length, "creator", "creators") },
      });
      const verifying: Run = { ...current, phase: "verifying", strategy };
      for (const creatorId of check) await enqueueBaseline(verifying, creatorId);
      if (fatal) throw fatal;
      return { action: "verify", round: run.round, creators: check.length };
    }
  }
  // Nothing (more) to compare: decide as if the comparison budget were spent.
  if (decision.action === "verify") decision = decide(current, brief, depth, env, t, strategy, investigation, depth.baselineChecks);

  if (decision.action === "refine") {
    const refined = await refine(current, brief, depth, ctx, env, t, strategy, decision);
    if ("summary" in refined) {
      if (fatal) throw fatal;
      return refined.summary;
    }
    strategy = { ...strategy, stopReason: refined.stop };
    return synthesize(current, brief, depth, ctx, env, t, strategy, { ...decision, action: "synthesize" }, measured, refined.fatal ?? fatal);
  }
  return synthesize(current, brief, depth, ctx, env, t, strategy, decision, measured, fatal);
}

/**
 * Relevance could not be judged after retries: stop with a clear state. With judged on-topic
 * evidence the run goes on to an honest, partial report; without any it fails with a plain message.
 */
async function relevanceUnavailable(run: Run, ctx: JobContext, env: StepEnv, err: unknown, earlier: ProviderError | null): Promise<EvaluateSummary> {
  await qualifyRunPosts(run, ctx, env);
  const rows = await loadRunPosts(run.id);
  const usable = rows.some((r) => (r.role === "example" || r.role === "discussion") && !isFinalRejection(r.rejectReason));
  let summary: EvaluateSummary;
  if (usable) {
    const t = await tally(run, env);
    const strategy: Strategy = {
      ...run.strategy,
      stopReason: "relevance_unavailable",
      lastDecision: {
        action: "synthesize",
        sufficient: false,
        reasons: ["relevance_unavailable"],
        gaps: ["Some posts could not be checked for relevance in time, so they were left out."],
      },
    };
    const handed = await finishCollection({ ...run, strategy }, { strategy });
    summary = handed ? { action: "synthesize", round: run.round, proven: t.summary.tally.proven, confirmed: 0, removed: 0 } : { skipped: "phase_changed" };
  } else {
    await failCollection(run, "relevance_failed", RELEVANCE_FAILED, env.now);
    summary = { failed: "relevance_failed" };
  }
  if (isFatalProviderError(err)) throw err;
  if (earlier) throw earlier;
  return summary;
}
