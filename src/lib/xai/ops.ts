import "server-only";

/**
 * The research operations the rest of the application calls.
 *
 * Every function here has the signature declared in `types.ts` and is carried out by one of two
 * providers: the real one (xAI Grok) or — only when INTEL_FAKE_PROVIDER=1 outside production — the
 * offline demo provider. The choice is made on every call, so nothing is fixed at import time.
 */
import { env } from "@/lib/env";
import { ProviderError } from "@/lib/errors";
import type { ReportDraft } from "@/lib/research/types";
import { fetchKeyInfo } from "./client";
import { fakeProbe, fakeProvider } from "./fake";
import { grokProbe, grokProvider } from "./grok";
import type {
  AnalyseLensInput,
  AnalysePostsInput,
  AnswerDraft,
  AnswerFollowUpInput,
  BriefDraft,
  CallContext,
  ContentDraft,
  FetchPostsInput,
  FetchProfileInput,
  FetchTimelineInput,
  GradeCreatorInput,
  GradeDraft,
  JudgeRelevanceInput,
  LensDraft,
  OpResult,
  PlanOutput,
  PlanRefinementInput,
  PlanResearchInput,
  PostAnalysisDraft,
  RefinementOutput,
  RelevanceJudgement,
  ResearchProvider,
  ResolveTopicsInput,
  ResolveTopicsOutput,
  RouteMessageInput,
  RouteOutput,
  SearchOutcome,
  SearchPostsInput,
  WriteBriefInput,
  WriteContentInput,
  WriteReportInput,
} from "./types";

function provider(): ResearchProvider {
  return env.fakeProvider() ? fakeProvider : grokProvider;
}

/** Plan the research for a question: the brief and the first search angles. */
export function planResearch(ctx: CallContext, input: PlanResearchInput): Promise<OpResult<PlanOutput>> {
  return provider().planResearch(ctx, input);
}

/** Decide the next round of searching, or that more searching will not help. */
export function planRefinement(ctx: CallContext, input: PlanRefinementInput): Promise<OpResult<RefinementOutput>> {
  return provider().planRefinement(ctx, input);
}

/** Run one search angle on X. The outcome says whether anything in it may be stored. */
export function searchPosts(ctx: CallContext, input: SearchPostsInput): Promise<OpResult<SearchOutcome>> {
  return provider().searchPosts(ctx, input);
}

/** Read an account's most recent original posts (what is normal for it) and its profile. */
export function fetchTimeline(ctx: CallContext, input: FetchTimelineInput): Promise<OpResult<SearchOutcome>> {
  return provider().fetchTimeline(ctx, input);
}

/** Read specific posts again. */
export function fetchPosts(ctx: CallContext, input: FetchPostsInput): Promise<OpResult<SearchOutcome>> {
  return provider().fetchPosts(ctx, input);
}

/** Read one account's public profile. */
export function fetchProfile(ctx: CallContext, input: FetchProfileInput): Promise<OpResult<SearchOutcome>> {
  return provider().fetchProfile(ctx, input);
}

/** Judge what each post is about against the definition of on-topic. Text only. */
export function judgeRelevance(ctx: CallContext, input: JudgeRelevanceInput): Promise<OpResult<{ judgements: RelevanceJudgement[] }>> {
  return provider().judgeRelevance(ctx, input);
}

/** Describe how each post is constructed (hook, format, angle). */
export function analysePosts(ctx: CallContext, input: AnalysePostsInput): Promise<OpResult<{ analyses: PostAnalysisDraft[] }>> {
  return provider().analysePosts(ctx, input);
}

/** Write the report from evidence that code has already selected and measured. */
export function writeReport(ctx: CallContext, input: WriteReportInput): Promise<OpResult<ReportDraft>> {
  return provider().writeReport(ctx, input);
}

/** Decide whether a follow-up message is answered from evidence, needs research, or asks for content. */
export function routeMessage(ctx: CallContext, input: RouteMessageInput): Promise<OpResult<RouteOutput>> {
  return provider().routeMessage(ctx, input);
}

/** Answer a follow-up from the evidence the conversation already holds. */
export function answerFollowUp(ctx: CallContext, input: AnswerFollowUpInput): Promise<OpResult<AnswerDraft>> {
  return provider().answerFollowUp(ctx, input);
}

/** Write original content grounded in the research. */
export function writeContent(ctx: CallContext, input: WriteContentInput): Promise<OpResult<ContentDraft>> {
  return provider().writeContent(ctx, input);
}

/** Turn what a customer says they care about into generic subjects to follow. */
export function resolveTopics(ctx: CallContext, input: ResolveTopicsInput): Promise<OpResult<ResolveTopicsOutput>> {
  return provider().resolveTopics(ctx, input);
}

/** Run one background lens over a subject's evidence. */
export function analyseLens(ctx: CallContext, input: AnalyseLensInput): Promise<OpResult<LensDraft>> {
  return provider().analyseLens(ctx, input);
}

/** Write a personal daily briefing from established findings. */
export function writeBrief(ctx: CallContext, input: WriteBriefInput): Promise<OpResult<BriefDraft>> {
  return provider().writeBrief(ctx, input);
}

/** Write a creator report from an account's own measured posts. */
export function gradeCreator(ctx: CallContext, input: GradeCreatorInput): Promise<OpResult<GradeDraft>> {
  return provider().gradeCreator(ctx, input);
}

/** The same operations as one object, for code that takes a provider as a dependency. */
export const ops: ResearchProvider = {
  planResearch,
  planRefinement,
  searchPosts,
  fetchTimeline,
  fetchPosts,
  fetchProfile,
  judgeRelevance,
  analysePosts,
  writeReport,
  routeMessage,
  answerFollowUp,
  writeContent,
  resolveTopics,
  analyseLens,
  writeBrief,
  gradeCreator,
};

const KEY_PROBLEMS: Partial<Record<ProviderError["kind"], string>> = {
  auth: "xAI rejected the configured API key.",
  billing: "xAI reports a billing problem on this account (credits used up or spending limit reached).",
  rate_limited: "xAI is rate-limiting this key at the moment. Try again shortly.",
  overloaded: "xAI is overloaded at the moment. Try again shortly.",
  server: "xAI answered the key check with a server error. Try again shortly.",
  timeout: "xAI did not answer the key check in time.",
  network: "xAI could not be reached from this deployment.",
  aborted: "The key check was cancelled.",
  parse: "xAI answered the key check with something unreadable.",
};

/**
 * Is the configured xAI key present and allowed to work? Uses the free key-information endpoint:
 * no model runs, nothing is billed and no ledger row is written. Never throws.
 */
export async function checkProviderKey(): Promise<{ ok: boolean; detail: string }> {
  if (env.fakeProvider()) {
    return { ok: true, detail: "The offline demo provider is active (INTEL_FAKE_PROVIDER=1): no xAI key is used and no real searches run." };
  }
  if (!env.xaiApiKey()) return { ok: false, detail: "No xAI API key is configured on this deployment (XAI_API_KEY)." };
  try {
    const info = await fetchKeyInfo();
    const label = [info.name ? `"${info.name}"` : null, info.redactedKey].filter(Boolean).join(" ");
    const which = label === "" ? "The configured key" : `Key ${label}`;
    if (info.keyDisabled) return { ok: false, detail: `${which} is disabled in the xAI console.` };
    if (info.keyBlocked) return { ok: false, detail: `${which} is blocked by xAI.` };
    if (info.teamBlocked) return { ok: false, detail: `${which} belongs to a team that xAI has blocked.` };
    return { ok: true, detail: `${which} is active.` };
  } catch (error) {
    if (error instanceof ProviderError) {
      const known = KEY_PROBLEMS[error.kind];
      return { ok: false, detail: known ? (error.status ? `${known} (HTTP ${error.status})` : known) : `The key check failed: ${error.message}` };
    }
    return { ok: false, detail: "The key check failed unexpectedly." };
  }
}

/**
 * The cheapest request that exercises the whole path — key, model, connection, ledger — for the
 * admin health page: no search tool, a one-word answer. Throws a ProviderError (with its ledger
 * row id) when it fails.
 */
export function probe(ctx: CallContext, model: string): Promise<OpResult<{ reply: string }>> {
  return env.fakeProvider() ? fakeProbe(ctx, model) : grokProbe(ctx, model);
}
