import "server-only";
import { researchEmailKey } from "@/lib/agents/notify";
import { followTopic, getAnalyses, getPosts, listUserTopics, saveAnalyses } from "@/lib/corpus";
import type { LibraryPost, PostAnalysis } from "@/lib/corpus/types";
import { isRetryable } from "@/lib/errors";
import { logEvent } from "@/lib/events";
import { listFindings, matchExisting, themeKey } from "@/lib/feed/store";
import type { Finding } from "@/lib/feed/types";
import type { Assessment, Classification } from "@/lib/intel/types";
import { enqueue } from "@/lib/jobs/queue";
import { PRIORITY, type JobContext } from "@/lib/jobs/types";
import { SessionContextSchema, emptySessionContext, type SessionContext } from "@/lib/research/context";
import { callContextFor } from "@/lib/research/dispatch";
import { evidenceRole, loadRunEvidence, pickEvidence, summarizeEvidence, toEvidenceItems, type EvidenceRow, type EvidenceSummary } from "@/lib/research/evidence";
import { describeUnsupported } from "@/lib/research/figures";
import {
  finishRun,
  loadRun,
  loadRunPosts,
  loadSearches,
  loadFocus,
  recordProgress,
  saveSessionContext,
  type Run,
  type RunPost,
} from "@/lib/research/runs";
import { confidenceFor, targetsFor } from "@/lib/research/sufficiency";
import type { Brief, EvidenceItem, Report, ReportDraft, ResearchMode, RunQuality } from "@/lib/research/types";
import { svc, unwrap, unwrapRows } from "@/lib/supabase/service";
import { analysePosts, writeReport, type PostAnalysisDraft, type WriteReportInput } from "@/lib/xai";
import { chunk, continueLater, errorCode, hasTime, stepEnv, type StepEnv } from "./collect";
import {
  assertNoLowReach,
  enforceReport,
  evidenceMixFor,
  finalizeReport,
  reportSupport,
  reserveSmallCreators,
  type EnforceContext,
} from "./enforce";
import { clip, codeCaveats, codeReport, noEvidenceReport, summarizeSetAside, WRITING_INCOMPLETE } from "./fallback";

/**
 * Step 5 of a customer research run (`research.synthesize`): turn the evidence the collection
 * gathered into the report the customer reads.
 *
 *   1. choose the posts to show (proven examples first, a reserve for smaller creators, the post the
 *      customer asked about always first);
 *   2. read how the proven and emerging posts are built (cached per post in the library);
 *   3. have the writer draft the report, then enforce every rule in code (`enforce.ts`) — with one
 *      rewrite when the draft quotes figures the evidence does not support;
 *   4. close the run, post the report into the conversation, remember what the conversation now
 *      knows, follow the topic for the dashboard and queue the "your research is ready" email.
 *
 * The customer always gets a report: with nothing on-topic, or when the writer cannot be reached on
 * the last attempt, the report is written in code from what was found (`fallback.ts`).
 */

export type SynthesizeSummary =
  | { skipped: "not_found" | "mission" | "not_writing" | "finished" }
  | { repaired: true }
  | {
      status: "complete" | "partial";
      evidence: number;
      proven: number;
      /** How the report was written. */
      writer: "model" | "evidence_summary" | "no_evidence" | "writing_failed";
      rewrite: boolean;
      closed: boolean;
    };

/** Time the writer needs in one attempt; with less left the step continues in the next attempt. */
const WRITE_MS = 45_000;
/** Time a second, corrective writing request needs. */
const REWRITE_MS = 60_000;
/** Time post analyses may take before writing. */
const ANALYSIS_MS = 100_000;
const ANALYSIS_BATCH = 25;
/** A customer who follows fewer topics than this starts following the topic they researched. */
const AUTO_FOLLOW_BELOW = 8;
const NOTIFY_DELAY_MS = 2 * 60_000;
const WRITE_LABEL = "Writing your report";
const REWRITE_INSTRUCTION = /^these figures are not in the evidence/i;

type Material = {
  brief: Brief | null;
  mode: ResearchMode;
  /** Every usable on-topic post of the run. */
  rows: EvidenceRow[];
  /** The posts the report shows, in order (the investigated post first). */
  picked: EvidenceRow[];
  investigatedId: string | null;
  investigatedFound: boolean;
  summary: EvidenceSummary;
  runPosts: RunPost[];
};

export async function synthesizeRun(runId: string, ctx: JobContext, now: Date): Promise<SynthesizeSummary> {
  const run = await loadRun(runId);
  if (!run) return { skipped: "not_found" };
  if (run.mission) return { skipped: "mission" };
  if ((run.status === "complete" || run.status === "partial") && run.report) {
    // An earlier attempt closed the run and stopped before posting it: finish that work once.
    return (await afterFinish(run, run.report, now)) ? { repaired: true } : { skipped: "finished" };
  }
  if (run.status !== "running" || run.phase !== "writing") return { skipped: "not_writing" };

  await recordProgress(run.id, { step: { key: "write", label: WRITE_LABEL, status: "active" } });
  const env = stepEnv(ctx, run, now);
  const material = await gatherMaterial(run, ctx, env);
  const sufficient = run.strategy.lastDecision?.sufficient === true;
  const targets = targetsFor(material.mode, run.depthName, env.policy.sources);
  const window = await windowFor(run, material.brief, now);
  const caveats = codeCaveats({
    mode: material.mode,
    proven: material.summary.tally.proven,
    targetExamples: targets.examples,
    awaitingComparison: material.summary.tally.awaitingBaseline,
    withoutNumbers: material.rows.filter((r) => r.assessment.flags.viewsUnavailable).length,
    sufficient,
    stopReason: run.strategy.stopReason,
    gaps: run.strategy.lastDecision?.gaps ?? [],
  });
  if (material.investigatedId && !material.investigatedFound) {
    caveats.unshift("We could not measure the post you asked about, so it is not shown with the evidence.");
  }

  if (material.picked.length === 0) {
    const report = noEvidenceReport({
      question: run.question,
      brief: material.brief,
      attempts: window.attempts,
      setAside: summarizeSetAside(material.runPosts, env.policy.sources.minRelevance),
      limitations: caveats,
      window: window.range,
      now,
      support: reportSupport([], {}, [run.question]),
    });
    const closed = await finish(run, report, { sufficient: false, reasons: run.strategy.lastDecision?.reasons ?? [], limitations: report.limitations }, "partial", now);
    return { status: "partial", evidence: 0, proven: 0, writer: "no_evidence", rewrite: false, closed };
  }

  const analyses = await analysesFor(run, material, ctx, env);
  const evidence = toEvidenceItems(material.picked, { analyses });
  const investigatedAlias = material.investigatedFound ? (evidence[0]?.alias ?? null) : null;
  assertNoLowReach(evidence, investigatedAlias);

  const tally = material.summary.tally;
  const writerTally = {
    relevant: tally.total,
    breakouts: tally.byClass.verified_outlier,
    highPerformers: tally.byClass.high_performer,
    emerging: tally.byClass.emerging,
    discussions: tally.byClass.discussion,
    provenCreators: tally.provenCreators,
  };
  const confidence = confidenceFor({ mode: material.mode, sufficient, tally, targets });
  const support = reportSupport(evidence, { ...writerTally, proven: tally.proven, creators: material.summary.creators }, [run.question, ...caveats]);
  const ectx: EnforceContext = {
    mode: material.mode,
    evidence,
    investigatedAlias,
    now,
    rules: {
      patternMinCreators: env.policy.sources.patternMinCreators,
      signalMinCreators: env.policy.sources.signalMinCreators,
      trendMinCreators: env.policy.sources.trendMinCreators,
    },
    caveats,
    confidence,
    support,
  };
  const quality = (limitations: string[]): RunQuality => ({ sufficient, reasons: run.strategy.lastDecision?.reasons ?? [], limitations });
  const status = sufficient ? "complete" : "partial";
  const proven = tally.proven;

  const fallback = (extra: string[]): Report =>
    codeReport({
      question: run.question,
      brief: material.brief,
      mode: material.mode,
      evidence,
      investigatedAlias,
      confidence,
      limitations: [...caveats, ...extra],
      window: window.range,
      now,
    });

  if (!material.brief) {
    const report = fallback([]);
    const closed = await finish(run, report, quality(report.limitations), "partial", now);
    return { status: "partial", evidence: evidence.length, proven, writer: "writing_failed", rewrite: false, closed };
  }

  const input: WriteReportInput = {
    model: env.policy.models.synthesis,
    today: env.today,
    brief: material.brief,
    evidence,
    tally: writerTally,
    caveats,
    focus: await loadFocus(run.userId),
  };
  const call = callContextFor(run, ctx.job, ctx.signal);

  let draft: ReportDraft;
  try {
    if (!hasTime(ctx, WRITE_MS) && !ctx.isLastAttempt) throw continueLater("writing");
    const res = await writeReport(call, input);
    await recordProgress(run.id, { costUsd: res.costUsd });
    draft = withoutRewriteInstruction(res.data);
  } catch (err) {
    if (isRetryable(err) && !ctx.isLastAttempt) throw err;
    const code = errorCode(err);
    await logEvent("warn", "research.synthesize", "The report was written from the evidence because the written analysis could not be completed", { runId: run.id, code }, code);
    const report = fallback([WRITING_INCOMPLETE]);
    const closed = await finish(run, report, quality(report.limitations), "partial", now);
    if (!isRetryable(err)) throw err;
    return { status: "partial", evidence: evidence.length, proven, writer: "writing_failed", rewrite: false, closed };
  }

  if (draft.trends.length > 0 && run.topicId) ectx.priorTrend = priorTrendLookup(await recentTrendFindings(run.topicId, now));
  let rewrite = false;
  let finalized: { report: Report; usedFallback: boolean };
  try {
    let outcome = enforceReport(draft, ectx);
    if (outcome.unsupported.length > 0 && hasTime(ctx, REWRITE_MS)) {
      try {
        const res = await writeReport(call, { ...input, caveats: [...caveats, describeUnsupported(outcome.unsupported)] });
        await recordProgress(run.id, { costUsd: res.costUsd });
        outcome = enforceReport(withoutRewriteInstruction(res.data), ectx);
        rewrite = true;
      } catch (err) {
        // The first draft stands; its unsupported sentences are removed below.
        const code = errorCode(err);
        await logEvent("info", "research.synthesize", "The corrective rewrite of a report did not complete", { runId: run.id, code }, code);
      }
    }
    finalized = finalizeReport(outcome.body, { ctx: ectx, question: run.question, brief: material.brief, window: window.range });
  } catch (err) {
    // A draft that cannot be made valid must not strand the run: the evidence is reported as is.
    const code = errorCode(err);
    await logEvent("warn", "research.synthesize", "The report was written from the evidence because the written analysis could not be made valid", { runId: run.id, code }, code);
    const report = fallback([WRITING_INCOMPLETE]);
    const closed = await finish(run, report, quality(report.limitations), "partial", now);
    return { status: "partial", evidence: evidence.length, proven, writer: "writing_failed", rewrite, closed };
  }
  const { report, usedFallback } = finalized;
  const closed = await finish(run, report, quality(report.limitations), status, now);
  return { status, evidence: evidence.length, proven, writer: usedFallback ? "evidence_summary" : "model", rewrite, closed };
}

/** A rewrite request's instruction is not a limitation, even when the writer repeats it. */
function withoutRewriteInstruction(draft: ReportDraft): ReportDraft {
  return { ...draft, limitations: draft.limitations.filter((l) => !REWRITE_INSTRUCTION.test(l.trim())) };
}

/* ------------------------------------------------------------------------------------------------
 * Evidence
 * ---------------------------------------------------------------------------------------------- */

async function gatherMaterial(run: Run, ctx: JobContext, env: StepEnv): Promise<Material> {
  const minRelevance = env.policy.sources.minRelevance;
  const [rows, runPosts] = await Promise.all([loadRunEvidence(run.id, { minRelevance }), loadRunPosts(run.id)]);
  const mode: ResearchMode = run.brief?.mode ?? "general";
  const investigatedId = run.strategy.investigation?.postId ?? null;
  const mix = evidenceMixFor(mode, run.depthName, env.policy.sources.maxExamplesPerCreator);
  const pool = rows.filter((r) => r.id !== investigatedId);
  const picked = reserveSmallCreators(pickEvidence(pool, mix), pool, {
    exampleSlots: mix.examples,
    // Qualification rules always come from the live policy (one qualification engine).
    smallAccountFollowers: ctx.policy.qualification.smallAccountFollowers,
    maxPerCreator: mix.maxPerCreator,
  });

  let investigated: EvidenceRow | null = null;
  if (investigatedId) investigated = rows.find((r) => r.id === investigatedId) ?? (await loadInvestigated(investigatedId, runPosts));
  return {
    brief: run.brief,
    mode,
    rows,
    picked: investigated ? [investigated, ...picked] : picked,
    investigatedId,
    investigatedFound: investigated !== null,
    summary: summarizeEvidence(rows),
    runPosts,
  };
}

function isAssessedPost(post: LibraryPost): post is LibraryPost & { assessment: Assessment; classification: Classification } {
  return post.assessment !== null && post.classification !== null;
}

/**
 * The post the customer asked about, whatever its class (a Low reach post included: it is shown
 * with its honest label, never as an example). Null when it was never measured.
 */
async function loadInvestigated(postId: string, runPosts: readonly RunPost[]): Promise<EvidenceRow | null> {
  const [post] = await getPosts([postId]);
  if (!post || !isAssessedPost(post)) return null;
  const judged = runPosts.find((p) => p.postId === postId) ?? null;
  return { id: post.id, creatorKey: post.creatorId, assessment: post.assessment, relevance: judged?.relevance ?? null, post, judged };
}

function toAnalysis(postId: string, a: PostAnalysisDraft): PostAnalysis {
  return {
    postId,
    hook: a.hook,
    hookType: a.hook_type,
    format: a.format,
    angle: a.angle,
    emotion: a.emotion,
    narrative: a.narrative,
    contentType: a.content_type,
    audienceSignal: a.audience_signal,
    controversy: a.controversy,
    isPromotional: a.is_promotional,
    summary: a.summary,
  };
}

/**
 * How the proven and emerging posts (and the investigated post) are built. Stored analyses are
 * reused; missing ones are requested in batches and saved straight away. Never fatal.
 */
async function analysesFor(run: Run, material: Material, ctx: JobContext, env: StepEnv): Promise<Map<string, PostAnalysis>> {
  const wanted = material.picked.filter((r) => r.id === material.investigatedId || evidenceRole(r.assessment) !== "discussion");
  if (wanted.length === 0) return new Map();
  let analyses: Map<string, PostAnalysis>;
  try {
    analyses = await getAnalyses(wanted.map((r) => r.id));
  } catch (err) {
    await logEvent("warn", "research.synthesize", "Stored post analyses could not be read", { runId: run.id, code: errorCode(err) });
    return new Map();
  }
  const missing = wanted.filter((r) => !analyses.has(r.id) && r.post.text.trim().length > 0);
  if (missing.length === 0 || !hasTime(ctx, ANALYSIS_MS)) return analyses;
  try {
    for (const batch of chunk(missing, ANALYSIS_BATCH)) {
      const byAlias = new Map(batch.map((r, i) => [`P${i + 1}`, r.id]));
      const res = await analysePosts(callContextFor(run, ctx.job, ctx.signal), {
        model: env.policy.models.light,
        posts: batch.map((r, i) => ({ alias: `P${i + 1}`, text: r.post.text, post_type: r.post.postType, media_type: r.post.mediaType })),
      });
      await recordProgress(run.id, { costUsd: res.costUsd });
      const items = res.data.analyses.flatMap((a) => {
        const postId = byAlias.get(a.alias);
        return postId ? [toAnalysis(postId, a)] : [];
      });
      if (items.length > 0) {
        await saveAnalyses(items, res.model, { now: env.now });
        for (const item of items) analyses.set(item.postId, item);
      }
      if (!hasTime(ctx, ANALYSIS_MS)) break;
    }
  } catch (err) {
    const code = errorCode(err);
    await logEvent("info", "research.synthesize", "Post analyses were skipped for this report", { runId: run.id, code }, code);
  }
  return analyses;
}

/** The dates actually searched (from the angles that ran) and what was tried, in the customer's terms. */
async function windowFor(run: Run, brief: Brief | null, now: Date): Promise<{ range: { from: string; to: string }; attempts: string[] }> {
  const searches = (await loadSearches(run.id)).filter((s) => s.status === "done" || s.status === "reused" || s.status === "failed");
  const froms = searches.map((s) => s.angle.from_date).filter((d): d is string => d !== null).sort();
  const tos = searches.map((s) => s.angle.to_date).filter((d): d is string => d !== null).sort();
  const days = brief?.window_days ?? 30;
  const to = tos[tos.length - 1] ?? dayOf(now);
  const from = froms[0] ?? dayOf(new Date(now.getTime() - days * 86_400_000));
  const attempts = [...new Set(searches.filter((s) => s.status !== "failed").map((s) => s.angle.purpose))];
  return { range: { from, to }, attempts };
}

function dayOf(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** Recent trend findings on the run's topic: an earlier look lets a trend show measured growth. */
async function recentTrendFindings(topicId: string, now: Date): Promise<Finding[]> {
  try {
    return await listFindings({ topicIds: [topicId], kinds: ["trend", "emerging_topic"], order: "recent", limit: 50 }, now);
  } catch {
    return [];
  }
}

function priorTrendLookup(findings: readonly Finding[]): EnforceContext["priorTrend"] {
  if (findings.length === 0) return undefined;
  const candidates = findings.map((f) => ({
    id: f.id,
    novelty_key: themeKey(f.title),
    title: f.title,
    status: "active",
    evidence_level: f.evidenceLevel,
    first_seen_at: f.firstSeenAt,
    postIds: f.body.evidence.map((e) => e.post_id),
  }));
  return (trend) => {
    const match = matchExisting({ kind: "trend", noveltyKey: themeKey(trend.name), title: trend.name, postIds: trend.postIds }, candidates);
    const finding = match ? findings.find((f) => f.id === match.id) : undefined;
    return finding ? { at: new Date(finding.lastConfirmedAt), creators: finding.independentCreators } : null;
  };
}

/* ------------------------------------------------------------------------------------------------
 * Closing the run
 * ---------------------------------------------------------------------------------------------- */

async function finish(run: Run, report: Report, quality: RunQuality, status: "complete" | "partial", now: Date): Promise<boolean> {
  const closed = await finishRun(run.id, { status, report, quality });
  if (closed) await afterFinish({ ...run, status, report, quality }, report, now);
  return closed;
}

async function hasReportMessage(run: Run): Promise<boolean> {
  if (!run.sessionId) return false;
  const rows = unwrapRows(
    await svc().from("research_messages").select("id").eq("session_id", run.sessionId).eq("run_id", run.id).eq("role", "assistant").eq("kind", "report").limit(1),
    "check report message",
  );
  return rows.length > 0;
}

/**
 * Everything that follows a closed run. Each step is idempotent; the report message is posted
 * last, so a retry after a crash repeats only what had not happened. Returns false when there was
 * nothing left to do.
 */
async function afterFinish(run: Run, report: Report, now: Date): Promise<boolean> {
  if (run.sessionId ? await hasReportMessage(run) : run.progress.some((p) => p.key === "write" && p.status === "done")) return false;
  await recordProgress(run.id, { step: { key: "write", label: WRITE_LABEL, status: "done" } });
  if (run.sessionId && run.userId) await updateConversation(run, report, now);
  if (run.userId && run.topicId) await followResearchedTopic(run.userId, run.topicId, run.id);
  if (run.userId && run.notifyOnComplete) {
    // Ids only: never report text or the question.
    await enqueue(
      "email.send",
      { template: "researchComplete", userId: run.userId, to: null, data: { runId: run.id } },
      {
        runAt: new Date(now.getTime() + NOTIFY_DELAY_MS),
        dedupeKey: researchEmailKey(run.id),
        paid: false,
        userId: run.userId,
        runId: run.id,
        priority: PRIORITY.interactive,
      },
    );
  }
  if (run.sessionId && run.userId) {
    unwrap(
      await svc()
        .from("research_messages")
        .insert({
          session_id: run.sessionId,
          user_id: run.userId,
          role: "assistant",
          kind: "report",
          content: report.headline,
          run_id: run.id,
          data: { run_id: run.id },
          status: "complete",
        })
        .select("id"),
      "post report message",
    );
  }
  return true;
}

/** What the conversation now knows, its title, and the question marked as answered. */
async function updateConversation(run: Run, report: Report, now: Date): Promise<void> {
  const sessionId = run.sessionId as string;
  const userId = run.userId as string;
  const session = unwrap(
    await svc().from("research_sessions").select("id, context").eq("id", sessionId).eq("user_id", userId).maybeSingle(),
    "load conversation",
  );
  if (!session) return;

  const parsed = SessionContextSchema.safeParse(session.context);
  const current: SessionContext = parsed.success ? parsed.data : emptySessionContext();
  let newerReport = false;
  if (current.last_run_id && current.last_run_id !== run.id) {
    const other = unwrap(await svc().from("research_runs").select("created_at").eq("id", current.last_run_id).maybeSingle(), "load conversation's latest run");
    newerReport = other !== null && new Date(other.created_at).getTime() > run.createdAt.getTime();
  }
  if (!newerReport) {
    await saveSessionContext(sessionId, contextFor(run, report, current), run.topicId);
  }

  const earlier = await svc()
    .from("research_messages")
    .select("id", { count: "exact", head: true })
    .eq("session_id", sessionId)
    .eq("role", "assistant")
    .eq("kind", "report");
  unwrap(earlier, "count conversation reports");
  const update: { last_message_at: string; title?: string } = { last_message_at: now.toISOString() };
  if ((earlier.count ?? 0) === 0 && run.brief) {
    const title = clip(run.brief.objective, 80);
    if (title) update.title = title;
  }
  unwrap(await svc().from("research_sessions").update(update).eq("id", sessionId).eq("user_id", userId).select("id"), "update conversation");
  unwrap(
    await svc().from("research_messages").update({ status: "complete" }).eq("run_id", run.id).eq("user_id", userId).eq("role", "user").eq("status", "pending").select("id"),
    "mark question answered",
  );
}

function contextFor(run: Run, report: Report, current: SessionContext): SessionContext {
  const titles = report.key_findings.map((k) => k.title).slice(0, 4);
  const digest = titles.length > 0 ? `${report.headline}. Key findings: ${titles.join("; ")}.` : `${report.headline}.`;
  return {
    brief: run.brief ?? current.brief,
    summary: clip(digest.replace(/\.\./g, "."), 600),
    evidence_index: report.evidence.slice(0, 80).map((e: EvidenceItem) => ({
      alias: e.alias,
      post_id: e.post_id,
      handle: e.handle,
      classification: e.classification,
      gist: clip(e.text.replace(/https?:\/\/\S+/g, ""), 80),
    })),
    last_run_id: run.id,
  };
}

/** A customer who follows only a few topics starts following the one they researched. */
async function followResearchedTopic(userId: string, topicId: string, runId: string): Promise<void> {
  try {
    const followed = await listUserTopics(userId);
    if (followed.length >= AUTO_FOLLOW_BELOW || followed.some((t) => t.id === topicId)) return;
    await followTopic(userId, topicId, "research");
  } catch (err) {
    const code = errorCode(err);
    await logEvent("info", "research.synthesize", "The researched topic could not be followed", { runId, code }, code);
  }
}
