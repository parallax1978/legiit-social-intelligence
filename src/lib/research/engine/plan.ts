import "server-only";
import { getPostByPlatformId, recallTopicPosts } from "@/lib/corpus/posts";
import { fingerprintSearch } from "@/lib/corpus/searches";
import { bumpDemand, getTopic, identifyingReference, resolveTopic } from "@/lib/corpus/topics";
import type { LibraryTopic } from "@/lib/corpus/types";
import { FatalError, isRetryable, RetryableError } from "@/lib/errors";
import { missionIntents } from "@/lib/agents/lens-map";
import { canonicalPostUrl, parsePostUrl } from "@/lib/intel/snowflake";
import type { Classification } from "@/lib/intel/types";
import type { JobContext } from "@/lib/jobs/types";
import { missionQuestion } from "@/lib/research/mission";
import { callContextFor } from "@/lib/research/dispatch";
import type { Strategy } from "@/lib/research/context";
import {
  attachPosts,
  loadFocus,
  loadRun,
  loadSearches,
  loadSessionContext,
  patchRun,
  recordProgress,
  transition,
  type Run,
  type RunSearch,
} from "@/lib/research/runs";
import { BriefSchema, type Angle, type AngleIntent, type Brief, type Want } from "@/lib/research/types";
import { depthFor } from "@/lib/settings/policy";
import { planResearch, type PlanResearchInput, type TopicGuidance } from "@/lib/xai";
import { angleSearchSpec, findPostUrl, sanitizeAngles, type PlannedAngle } from "./angles";
import { failCollection, fanOutRound, isFatalProviderError, recordRoundProgress, startRoundSearches, stepEnv, type StepEnv } from "./collect";

/**
 * Step 1 of a research run (`research.plan`): understand the question, decide the first round of
 * search angles, attach what the library already knows, reuse identical recent searches, and queue
 * the searches.
 */

export type PlanSummary =
  | { planned: true; angles: number; queued: number; reused: number; fromLibrary: number; topicId: string | null }
  | { resumed: true; queued: number }
  | { failed: string };

const PLAN_FAILED = "We couldn't work out how to research this question. Please try again in a few minutes.";
const TOPIC_MISSING = "This subject is no longer available for research.";
const LIBRARY_LIMIT = 60;
const RECALL_CLASSES: Classification[] = ["verified_outlier", "high_performer", "emerging", "discussion"];
const DAY_MS = 86_400_000;

/** What each background lens asks of the brief. */
const LENS_WANTS: Record<string, Want> = {
  standouts: "examples",
  momentum: "trends",
  voices: "audience",
  debates: "debates",
  creators: "creators",
  patterns: "patterns",
  opportunities: "opportunities",
};

function guidanceOf(topic: LibraryTopic): TopicGuidance {
  return {
    name: topic.name,
    description: topic.description ?? "",
    scope: topic.guidance.scope ?? "",
    include: topic.guidance.include ?? [],
    exclude: topic.guidance.exclude ?? [],
  };
}

function hasGuidance(topic: LibraryTopic): boolean {
  const g = topic.guidance;
  return Boolean(g.scope?.trim()) || (g.include?.length ?? 0) > 0 || (g.exclude?.length ?? 0) > 0 || (g.queries?.length ?? 0) > 0;
}

function cut(list: readonly string[], items: number, chars: number): string[] {
  return list
    .map((s) => s.replace(/\s+/g, " ").trim().slice(0, chars))
    .filter(Boolean)
    .slice(0, items);
}

/**
 * The brief of a background sweep whose lenses need no searching of their own: built from the
 * topic's stored guidance, without asking the planner. The run then relies on the library alone.
 */
export function missionBrief(topic: LibraryTopic, lenses: readonly string[], windowDays: number): Brief {
  const wants = [...new Set(lenses.map((lens) => LENS_WANTS[lens]).filter((w): w is Want => w !== undefined))];
  const objective = missionQuestion(topic.name);
  return BriefSchema.parse({
    objective: objective.slice(0, 400),
    mode: "discover_content",
    topic: { name: topic.name.slice(0, 80), description: (topic.description ?? `Posts about ${topic.name}.`).slice(0, 600) },
    relevance: {
      scope: (topic.guidance.scope?.trim() || `The post is about ${topic.name} itself.`).slice(0, 800),
      include: cut(topic.guidance.include ?? [], 12, 160),
      exclude: cut(topic.guidance.exclude ?? [], 12, 160),
    },
    audience: null,
    window_days: Math.min(Math.max(Math.round(windowDays), 1), 365),
    language: "en",
    wants: wants.length > 0 ? wants : ["examples"],
    handles: [],
    post_urls: [],
    assumptions: [],
  });
}

/** The post a customer asked about, from their question or from what the run already recorded. */
function investigatedUrl(run: Run): string | null {
  const fromQuestion = findPostUrl(run.question);
  if (fromQuestion) return fromQuestion;
  const id = run.strategy.investigation?.platformPostId;
  return id ? canonicalPostUrl(null, id) : null;
}

async function investigationFor(brief: Brief, run: Run, postUrl: string | null): Promise<Strategy["investigation"]> {
  if (brief.mode !== "post_investigation") return run.strategy.investigation;
  const url = postUrl ?? brief.post_urls.find((u) => parsePostUrl(u) !== null) ?? null;
  const parsed = url ? parsePostUrl(url) : null;
  const platformPostId = parsed?.id ?? run.strategy.investigation?.platformPostId ?? null;
  if (!platformPostId) return run.strategy.investigation;
  const known = await getPostByPlatformId(platformPostId);
  return { platformPostId, postId: known?.id ?? null, creatorId: known?.creatorId ?? null };
}

/** Resolve the shared topic of a customer's question. Null when its name is not a generic subject name. */
async function customerTopic(brief: Brief): Promise<string | null> {
  const offered = [brief.topic.description, brief.relevance.scope, ...brief.relevance.include, ...brief.relevance.exclude];
  // Guidance becomes shared: it is offered only when nothing in it could point at a person or a site.
  const shareable = offered.every((text) => identifyingReference(text) === null);
  try {
    const topic = await resolveTopic({
      name: brief.topic.name,
      description: shareable ? brief.topic.description : null,
      scope: shareable ? brief.relevance.scope : null,
      include: shareable ? brief.relevance.include : [],
      exclude: shareable ? brief.relevance.exclude : [],
      origin: "user_demand",
    });
    return topic.id;
  } catch (err) {
    if (err instanceof FatalError && err.code === "invalid_topic_name") return null;
    throw err;
  }
}

type Proposal = { brief: Brief; angles: unknown[]; topicId: string | null; lensByIntent: Partial<Record<AngleIntent, string>> | null };

async function propose(run: Run, ctx: JobContext, env: StepEnv): Promise<Proposal | { failed: string }> {
  const depth = run.policy?.depth ?? depthFor(ctx.policy, run.depthName);
  const base = { model: env.policy.models.planner, today: env.today, defaultWindowDays: env.policy.collection.lookbackDays, maxAngles: depth.firstRoundAngles };

  if (run.mission) {
    const topic = await getTopic(run.mission.topic_id);
    if (!topic) {
      await failCollection(run, "topic_missing", TOPIC_MISSING, env.now);
      return { failed: "topic_missing" };
    }
    const { intents, lensByIntent } = missionIntents(run.mission.lenses);
    if (intents.length === 0 && hasGuidance(topic)) {
      return { brief: missionBrief(topic, run.mission.lenses, env.policy.collection.lookbackDays), angles: [], topicId: topic.id, lensByIntent };
    }
    const input: PlanResearchInput = {
      ...base,
      question: run.question,
      focus: null,
      previous: null,
      postUrl: null,
      mission: { topic: guidanceOf(topic), intents, lensByIntent, knownQueries: topic.guidance.queries ?? [] },
    };
    const plan = await callPlanner(run, ctx, input);
    return { brief: plan.brief, angles: plan.angles, topicId: topic.id, lensByIntent };
  }

  const session = run.sessionId ? await loadSessionContext(run.sessionId) : null;
  const input: PlanResearchInput = {
    ...base,
    question: run.question,
    focus: await loadFocus(run.userId),
    previous: session?.brief ? { brief: session.brief, summary: session.summary } : null,
    postUrl: investigatedUrl(run),
    mission: null,
  };
  const plan = await callPlanner(run, ctx, input);
  return { brief: plan.brief, angles: plan.angles, topicId: await customerTopic(plan.brief), lensByIntent: null };
}

async function callPlanner(run: Run, ctx: JobContext, input: PlanResearchInput): Promise<{ brief: Brief; angles: unknown[] }> {
  const res = await planResearch(callContextFor(run, ctx.job, ctx.signal), input);
  await recordProgress(run.id, { costUsd: res.costUsd });
  const brief = BriefSchema.safeParse(res.data.brief);
  if (!brief.success) throw new RetryableError("The plan for this run could not be read", { code: "plan_unreadable" });
  return { brief: brief.data, angles: Array.isArray(res.data.angles) ? res.data.angles : [] };
}

/** Attach the library's recent on-topic posts (round 0). Returns how many were found. */
async function recallLibrary(run: Run, brief: Brief, topicId: string | null, env: StepEnv): Promise<number> {
  if (!topicId) {
    await recordProgress(run.id, { step: { key: "library", label: "Checking what we already know", status: "done", detail: "Nothing on this yet — starting fresh" } });
    return 0;
  }
  const since = new Date(env.now.getTime() - brief.window_days * DAY_MS);
  const posts = await recallTopicPosts(topicId, { since, minRelevance: env.policy.sources.minRelevance, limit: LIBRARY_LIMIT, classes: RECALL_CLASSES });
  if (posts.length > 0) await attachPosts(run.id, posts.map((p) => ({ postId: p.id, source: "library" as const, round: 0 })));
  await recordProgress(run.id, {
    step: {
      key: "library",
      label: "Checking what we already know",
      status: "done",
      detail: posts.length > 0 ? `${posts.length} relevant ${posts.length === 1 ? "post" : "posts"} from earlier research` : "Nothing on this yet — starting fresh",
    },
  });
  return posts.length;
}

/** Move the run into its first round of searching and queue the work. */
async function launch(run: Run, brief: Brief, searches: RunSearch[]): Promise<number> {
  const moved = await transition(run.id, { phases: ["planning"], round: 0 }, { phase: "searching", round: 1 });
  if (!moved) {
    const current = await loadRun(run.id);
    if (!current || current.status !== "running" || current.phase !== "searching" || current.round !== 1) return 0;
  }
  const assumptions = brief.assumptions.length > 0 ? ` Assumed: ${brief.assumptions.join(" ")}` : "";
  await recordProgress(run.id, {
    step: { key: "understand", label: run.mission ? "Understanding the subject" : "Understanding your question", status: "done", detail: `${brief.objective}${assumptions}`.slice(0, 1000) },
  });
  if (searches.length > 0) await recordRoundProgress(run, 1, searches);
  const current = (await loadRun(run.id)) ?? run;
  return fanOutRound(current, 1);
}

/**
 * Plan a run that has just started. Expects a running run in phase "planning" (round 0), or one
 * that a previous attempt already moved to round 1 (then only the queuing is repeated).
 */
export async function planRun(run: Run, ctx: JobContext, now: Date): Promise<PlanSummary> {
  const env = stepEnv(ctx, run, now);

  if (run.phase === "searching" && run.round === 1) return { resumed: true, queued: await fanOutRound(run, 1) };

  // A previous attempt already stored the plan: do not ask the planner again.
  const existing = await loadSearches(run.id, 1);
  if (existing.length > 0 && run.brief) {
    await recallLibrary(run, run.brief, run.topicId, env);
    return { resumed: true, queued: await launch(run, run.brief, existing) };
  }

  let proposal: Proposal | { failed: string };
  try {
    proposal = await propose(run, ctx, env);
  } catch (err) {
    if (isRetryable(err) && !ctx.isLastAttempt) throw err;
    await failCollection(run, "plan_failed", PLAN_FAILED, now);
    if (isFatalProviderError(err)) throw err;
    return { failed: "plan_failed" };
  }
  if ("failed" in proposal) return proposal;

  const { brief, topicId } = proposal;
  const depth = run.policy?.depth ?? depthFor(ctx.policy, run.depthName);
  const planned: PlannedAngle[] = sanitizeAngles(proposal.angles, {
    today: env.today,
    windowDays: brief.window_days,
    maxAngles: depth.firstRoundAngles,
    question: run.mission ? null : run.question,
    lensByIntent: proposal.lensByIntent,
    fingerprint: (angle: Angle) => fingerprintSearch(angleSearchSpec(angle, topicId)),
  });

  const investigation = await investigationFor(brief, run, run.mission ? null : investigatedUrl(run));
  const strategy: Strategy = { ...run.strategy, investigation };
  await patchRun(run.id, { brief, topicId, strategy });
  const searches = await startRoundSearches(run, 1, planned, env);
  if (topicId && !run.mission) await bumpDemand(topicId, { research: true });

  const updated: Run = { ...run, brief, topicId, strategy };
  const fromLibrary = await recallLibrary(updated, brief, topicId, env);
  const queued = await launch(updated, brief, searches);
  return {
    planned: true,
    angles: searches.length,
    queued,
    reused: searches.filter((s) => s.status === "reused").length,
    fromLibrary,
    topicId,
  };
}
