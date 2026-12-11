/**
 * From the application's views (camelCase, as the app renders them) to the REST API's objects
 * (snake_case, as documented in ./schemas.ts). Every mapper is typed against the documented schema,
 * so a field cannot be added to or dropped from a response without the OpenAPI document following.
 *
 * Contract objects that are already snake_case (EvidenceItem, Report, finding bodies, DraftContent,
 * CreatorReport, AnswerData) pass through unchanged. Timestamps are normalised to ISO 8601 UTC.
 *
 * Pure: no I/O.
 */
import type { z } from "zod";
import type { CreatorReportView, PublicCreatorView } from "@/lib/creators/types";
import type { MyTopic } from "@/lib/feed/topics";
import type { Finding } from "@/lib/feed/types";
import type { Allowance, AllowanceKind } from "@/lib/limits";
import type { DraftView, MessageView, RunView, SessionSummary, SessionView } from "@/lib/research/views";
import type { SavedDraftView, SavedFindingView, SavedItemView, SavedPostView, SavedResearchView } from "@/lib/saved/types";
import type {
  ApiAllowance,
  ApiCreatorReportStatus,
  ApiDraft,
  ApiFinding,
  ApiPublicCreator,
  ApiRun,
  ApiSavedItem,
  ApiSession,
  ApiSessionSummary,
  ApiTopic,
  ApiTopicFollowed,
  CLASS_LABELS,
  MessageSchema,
  SavedDraftSchema,
  SavedFindingSchema,
  SavedPostSchema,
  SavedResearchSchema,
} from "./schemas";

/** A timestamp as ISO 8601 UTC. Database text such as "2026-03-01 09:00:00+00" is converted; anything unreadable is returned as given. */
export function isoTime(value: string): string {
  const normalised = value.trim().replace(" ", "T").replace(/(T[\d:.]+[+-]\d{2})$/, "$1:00");
  let ms = Date.parse(normalised);
  if (!Number.isFinite(ms)) ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : value;
}

export function isoTimeOrNull(value: string | null | undefined): string | null {
  return value === null || value === undefined ? null : isoTime(value);
}

/* ------------------------------------------------------------------------------------------------
 * Account
 * ---------------------------------------------------------------------------------------------- */

const ALLOWANCE_NAME: Record<AllowanceKind, ApiAllowance["kind"]> = {
  research: "research",
  deepResearch: "deep_research",
  followUps: "follow_ups",
  grades: "creator_reports",
  drafts: "drafts",
  apiResearch: "api_research",
};

const ALLOWANCE_LABEL: Record<AllowanceKind, string> = {
  research: "Research",
  deepResearch: "Deep research",
  followUps: "Follow-up questions",
  grades: "Creator reports",
  drafts: "Content drafts",
  apiResearch: "Research from the API and extension",
};

export function toApiAllowance(allowance: Allowance): ApiAllowance {
  return {
    kind: ALLOWANCE_NAME[allowance.kind],
    label: ALLOWANCE_LABEL[allowance.kind],
    limit: allowance.limit,
    used: allowance.used,
    remaining: allowance.remaining,
    reset_at: allowance.resetAt.toISOString(),
  };
}

/* ------------------------------------------------------------------------------------------------
 * Topics and findings
 * ---------------------------------------------------------------------------------------------- */

export function toApiTopic(topic: MyTopic): ApiTopic {
  return {
    id: topic.id,
    slug: topic.slug,
    name: topic.name,
    description: topic.description,
    status: topic.status,
    findings: topic.findings,
    added_by: topic.addedBy,
    followed_at: isoTimeOrNull(topic.followedAt),
  };
}

export function toApiTopicFollowed(result: { topic: MyTopic; alreadyFollowing: boolean; research: "started" | "recent" | "not_started" }): ApiTopicFollowed {
  return { status: "followed", topic: toApiTopic(result.topic), already_following: result.alreadyFollowing, research: result.research };
}

export function toApiFinding(finding: Finding): ApiFinding {
  return {
    id: finding.id,
    kind: finding.kind,
    topic: finding.topic ? { id: finding.topic.id, slug: finding.topic.slug, name: finding.topic.name } : null,
    title: finding.title,
    summary: finding.summary,
    body: finding.body,
    evidence_level: finding.evidenceLevel,
    independent_creators: finding.independentCreators,
    evidence_count: finding.evidenceCount,
    score: finding.score,
    first_seen_at: isoTime(finding.firstSeenAt),
    last_confirmed_at: isoTime(finding.lastConfirmedAt),
    seen: finding.seen ?? null,
    saved: finding.saved ?? null,
  };
}

/* ------------------------------------------------------------------------------------------------
 * Research
 * ---------------------------------------------------------------------------------------------- */

export function toApiRun(run: RunView): ApiRun {
  return {
    id: run.id,
    session_id: run.sessionId,
    question: run.question,
    depth: run.depth,
    status: run.status,
    phase: run.phase,
    round: run.round,
    progress: run.progress,
    stats: run.stats,
    brief: run.brief,
    report: run.report,
    quality: run.quality,
    error: run.error,
    created_at: isoTime(run.createdAt),
    started_at: isoTimeOrNull(run.startedAt),
    completed_at: isoTimeOrNull(run.completedAt),
  };
}

export function toApiDraft(draft: DraftView): ApiDraft {
  return {
    id: draft.id,
    session_id: draft.sessionId,
    kind: draft.kind,
    platform: draft.platform,
    title: draft.title,
    status: draft.status,
    content: draft.content,
    created_at: isoTime(draft.createdAt),
  };
}

export function toApiMessage(message: MessageView): z.infer<typeof MessageSchema> {
  return {
    id: message.id,
    role: message.role,
    kind: message.kind,
    text: message.text,
    status: message.status,
    run_id: message.runId,
    answer: message.answer,
    draft: message.draft ? toApiDraft(message.draft) : null,
    created_at: isoTime(message.createdAt),
  };
}

export function toApiSessionSummary(session: SessionSummary): ApiSessionSummary {
  return {
    id: session.id,
    title: session.title,
    is_saved: session.isSaved,
    status: session.status,
    preview: session.preview,
    last_run: session.lastRun,
    last_message_at: isoTime(session.lastMessageAt),
    created_at: isoTime(session.createdAt),
  };
}

export function toApiSession(session: SessionView): ApiSession {
  return {
    id: session.id,
    title: session.title,
    is_saved: session.isSaved,
    status: session.status,
    origin: session.origin,
    created_at: isoTime(session.createdAt),
    messages: session.messages.map(toApiMessage),
    runs: session.runs.map(toApiRun),
    busy: session.busy ? { run_id: session.busy.runId, message_id: session.busy.messageId } : null,
  };
}

/* ------------------------------------------------------------------------------------------------
 * Creators
 * ---------------------------------------------------------------------------------------------- */

export function toApiCreatorReport(view: CreatorReportView): ApiCreatorReportStatus {
  return {
    id: view.id,
    handle: view.handle,
    status: view.status,
    stage: view.stage,
    created_at: isoTime(view.createdAt),
    completed_at: isoTimeOrNull(view.completedAt),
    error: view.error,
    report: view.report,
  };
}

export function toApiPublicCreator(view: PublicCreatorView): ApiPublicCreator {
  return {
    handle: view.handle,
    display_name: view.displayName,
    bio: view.bio,
    followers: view.followers,
    followers_observed_at: isoTimeOrNull(view.followersObservedAt),
    url: view.url,
    grade: view.grade
      ? { grade: view.grade.grade, score: view.grade.score, posts_measured: view.grade.postsMeasured, generated_at: isoTime(view.grade.generated_at) }
      : null,
    usual: view.usual
      ? {
          median_views: view.usual.medianViews,
          p25_views: view.usual.p25Views,
          p75_views: view.usual.p75Views,
          median_engagement_rate: view.usual.medianEngagementRate,
          posts_per_week: view.usual.postsPerWeek,
          sample_size: view.usual.sampleSize,
          window_days: view.usual.windowDays,
          reliability: view.usual.reliability,
          computed_at: isoTime(view.usual.computedAt),
        }
      : null,
    examples: view.examples,
    ranking: view.ranking,
  };
}

/* ------------------------------------------------------------------------------------------------
 * Saved items
 * ---------------------------------------------------------------------------------------------- */

type ClassLabel = (typeof CLASS_LABELS)[number];
const KNOWN_LABELS: readonly string[] = ["Breakout", "High performer", "Emerging", "Discussion", "Low reach"];

function classLabel(label: string): ClassLabel {
  return (KNOWN_LABELS.includes(label) ? label : "Low reach") as ClassLabel;
}

/** A saved post is labelled by its class name (`class_label`), never by how a report used it. */
function toApiSavedPost(post: SavedPostView): z.infer<typeof SavedPostSchema> {
  switch (post.state) {
    case "available":
      return {
        state: "available",
        post_id: post.postId,
        url: post.url,
        class_label: classLabel(post.classLabel),
        proven: post.proven,
        observed_at: isoTimeOrNull(post.observedAt),
        evidence: post.evidence,
      };
    case "measuring":
      return {
        state: "measuring",
        post_id: post.postId,
        url: post.url,
        handle: post.handle,
        display_name: post.displayName,
        text: post.text,
        posted_at: isoTime(post.postedAt),
        message: post.message,
      };
    case "unavailable":
      return { state: "unavailable", post_id: post.postId, message: post.message };
  }
}

function toApiSavedFinding(finding: SavedFindingView): z.infer<typeof SavedFindingSchema> {
  switch (finding.state) {
    case "current":
      return { state: "current", finding_id: finding.findingId, finding: toApiFinding(finding.finding) };
    case "no_longer_current":
      return {
        state: "no_longer_current",
        finding_id: finding.findingId,
        title: finding.title,
        kind: finding.kind,
        topic: finding.topic ? { id: finding.topic.id, slug: finding.topic.slug, name: finding.topic.name } : null,
        message: finding.message,
      };
    case "unavailable":
      return { state: "unavailable", finding_id: finding.findingId, message: finding.message };
  }
}

function toApiSavedResearch(research: SavedResearchView): z.infer<typeof SavedResearchSchema> {
  if (research.state === "unavailable") return { state: "unavailable", session_id: research.sessionId, message: research.message };
  return {
    state: "available",
    session_id: research.sessionId,
    title: research.title,
    status: research.status,
    last_run: research.lastRun,
    last_message_at: isoTime(research.lastMessageAt),
  };
}

function toApiSavedDraft(draft: SavedDraftView): z.infer<typeof SavedDraftSchema> {
  if (draft.state === "unavailable") return { state: "unavailable", draft_id: draft.draftId, message: draft.message };
  return {
    state: "available",
    draft_id: draft.draftId,
    session_id: draft.sessionId,
    title: draft.title,
    kind: draft.kind,
    platform: draft.platform,
    status: draft.status,
    created_at: isoTime(draft.createdAt),
  };
}

export function toApiSavedItem(item: SavedItemView): ApiSavedItem {
  const base = { id: item.id, note: item.note, tags: item.tags, source: item.source, saved_at: isoTime(item.savedAt) };
  switch (item.kind) {
    case "post":
      return { ...base, kind: "post", post: toApiSavedPost(item.post) };
    case "finding":
      return { ...base, kind: "finding", finding: toApiSavedFinding(item.finding) };
    case "research":
      return { ...base, kind: "research", research: toApiSavedResearch(item.research) };
    case "draft":
      return { ...base, kind: "draft", draft: toApiSavedDraft(item.draft) };
  }
}
