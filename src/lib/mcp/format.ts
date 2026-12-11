/**
 * What the MCP tools return: compact JSON (`structuredContent`) and a short text summary for each
 * kind of result. The summary form keeps the essentials; `detail: "full"` returns everything.
 *
 * Wording rules (customer-facing): numbers that were not observed stay null, never zero; classes
 * are named as customers know them (breakout, high performer, emerging, discussion, low reach);
 * a creator's usual results are called that. Measured values and interpretation are kept in
 * separate, clearly named fields.
 *
 * Pure: no I/O and no clock.
 */
import type { CreatorReport, CreatorReportView } from "@/lib/creators/types";
import { FINDING_KIND_LABEL, type Finding } from "@/lib/feed/types";
import { CLASSIFICATION_LABEL, type Classification } from "@/lib/intel/types";
import { DRAFT_KIND_LABEL, DRAFT_PLATFORM_LABEL, type AnswerData, type EvidenceItem, type Report } from "@/lib/research/types";
import type { DraftView, MessageView, RunView, SessionView } from "@/lib/research/views";
import type { SavedItemView } from "@/lib/saved/types";

export type Detail = "summary" | "full";

/** Text of a post in the summary form. */
const POST_TEXT_SUMMARY = 280;
/** Supporting posts shown per finding / answer in the summary form. */
const POSTS_PER_FINDING = 3;
const POSTS_PER_ANSWER = 5;
const REPORT_POSTS_SUMMARY = 8;
const CREATOR_TOP_POSTS_SUMMARY = 3;

export function clip(text: string, max: number): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  return `${chars.slice(0, Math.max(1, max - 1)).join("").trimEnd()}…`;
}

/** Text as a sentence: ends with a full stop unless it already ends with punctuation. */
function sentence(text: string): string {
  const trimmed = text.trim();
  return /[.!?…]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

function plural(n: number, one: string, many: string): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
}

/* ------------------------------------------------------------------------------------------------
 * Posts
 * ---------------------------------------------------------------------------------------------- */

export type PostClass = "breakout" | "high_performer" | "emerging" | "discussion" | "low_reach";

export const CLASS_KEY: Record<Classification, PostClass> = {
  verified_outlier: "breakout",
  high_performer: "high_performer",
  emerging: "emerging",
  discussion: "discussion",
  unqualified: "low_reach",
};

/** Customer class key → the stored classification. */
export const CLASSIFICATION_OF: Record<Exclude<PostClass, "low_reach">, Exclude<Classification, "unqualified">> = {
  breakout: "verified_outlier",
  high_performer: "high_performer",
  emerging: "emerging",
  discussion: "discussion",
};

const FLAG_NOTES: Record<keyof EvidenceItem["flags"], string> = {
  exceptional: "Exceptional even for this creator.",
  still_growing: "Still gaining views when we last looked, so the final numbers may be higher.",
  typical_for_account: "Normal for this account: strong reach, but in line with its usual results.",
  large_account_unverified: "A large account that we have not yet compared with its usual results.",
  small_account: "A small account.",
  views_unavailable: "We did not see a view count for this post.",
  weak_engagement: "Few interactions for this much reach.",
};

export type PostOut = {
  /** How reports, answers and drafts cite the post ([P1]). */
  ref?: string;
  post_id: string;
  url: string;
  author: { handle: string; display_name: string | null; followers: number | null };
  text: string;
  posted_at: string;
  /** When the numbers below were observed; null when none was. */
  numbers_observed_at: string | null;
  metrics: EvidenceItem["metrics"];
  class: PostClass;
  class_label: string;
  /** Whether the post may be cited as proof of what works (a breakout, or a high performer that is not simply this account's usual). */
  counts_as_proof: boolean;
  /** One factual sentence about the measured performance. */
  performance: string;
  post_type?: EvidenceItem["post_type"];
  media_type?: EvidenceItem["media_type"];
  /** Relevance to the question or subject (0–1), where judged. */
  relevance?: number | null;
  measures?: Record<string, number | string | null>;
  notes?: string[];
  /** AI reading of how the post is built. Interpretation, not measurement. */
  interpretation?: EvidenceItem["analysis"];
};

/** One measured post. `withRef` keeps its [P1] alias (inside reports, answers, findings and drafts). */
export function postOut(item: EvidenceItem, detail: Detail, opts: { withRef?: boolean; classLabel?: string } = {}): PostOut {
  const out: PostOut = {
    post_id: item.post_id,
    url: item.url,
    author: { handle: item.handle, display_name: item.display_name, followers: item.followers },
    text: detail === "full" ? item.text : clip(item.text, POST_TEXT_SUMMARY),
    posted_at: item.posted_at,
    numbers_observed_at: item.observed_at,
    metrics: { ...item.metrics },
    class: CLASS_KEY[item.classification],
    class_label: opts.classLabel ?? CLASSIFICATION_LABEL[item.classification],
    counts_as_proof: item.role === "example",
    performance: item.performance,
  };
  if (opts.withRef) out.ref = item.alias;
  if (detail === "full") {
    const f = item.facts;
    out.post_type = item.post_type;
    out.media_type = item.media_type;
    out.relevance = item.relevance;
    out.measures = {
      age_hours: f.age_hours,
      engagement_rate: f.engagement_rate,
      views_per_follower: f.follower_reach,
      creator_usual_views: f.baseline_median_views,
      creator_usual_based_on_posts: f.baseline_sample,
      creator_usual_reliability: f.baseline_reliability,
      times_creator_usual: f.outlier_ratio,
      subject_percentile: f.niche_percentile,
      views_per_hour: f.observed_velocity,
      times_observed: f.observation_count,
    };
    out.notes = (Object.keys(FLAG_NOTES) as (keyof EvidenceItem["flags"])[]).filter((k) => item.flags[k]).map((k) => FLAG_NOTES[k]);
    out.interpretation = item.analysis;
  }
  return out;
}

function postsOut(items: readonly EvidenceItem[], detail: Detail, max: number): { posts: PostOut[]; omitted: number } {
  const shown = detail === "full" ? items : items.slice(0, max);
  return { posts: shown.map((p) => postOut(p, detail, { withRef: true })), omitted: items.length - shown.length };
}

/* ------------------------------------------------------------------------------------------------
 * search_library
 * ---------------------------------------------------------------------------------------------- */

export function searchOut(items: readonly EvidenceItem[], nextCursor: string | null, detail: Detail): { data: Record<string, unknown>; summary: string } {
  const posts = items.map((p) => postOut(p, detail));
  const proof = posts.filter((p) => p.counts_as_proof).length;
  const data = { posts, count: posts.length, next_cursor: nextCursor };
  let summary: string;
  if (posts.length === 0) {
    summary = "We found no measured posts that match. Try fewer words, another class or a longer time range.";
  } else {
    const top = posts[0];
    summary =
      `We found ${plural(posts.length, "measured post", "measured posts")}, strongest first; ${plural(proof, "counts", "count")} as proof of what works. ` +
      `Top: @${top.author.handle} (${top.class_label}) — ${top.performance}` +
      (nextCursor ? " More results are available with next_cursor." : "");
  }
  return { data, summary };
}

/* ------------------------------------------------------------------------------------------------
 * Findings (get_feed)
 * ---------------------------------------------------------------------------------------------- */

export function findingOut(finding: Finding, detail: Detail): Record<string, unknown> {
  const { kind: _kind, evidence, ...details } = finding.body;
  void _kind;
  const posts = postsOut(evidence, detail, POSTS_PER_FINDING);
  const out: Record<string, unknown> = {
    finding_id: finding.id,
    kind: finding.kind,
    kind_label: FINDING_KIND_LABEL[finding.kind],
    topic: finding.topic,
    title: finding.title,
    summary: finding.summary,
    evidence_level: finding.evidenceLevel,
    independent_creators: finding.independentCreators,
    posts_behind_it: finding.evidenceCount,
    first_seen_at: finding.firstSeenAt,
    last_confirmed_at: finding.lastConfirmedAt,
    details,
    posts: posts.posts,
  };
  if (posts.omitted > 0) out.posts_not_shown = posts.omitted;
  if (finding.seen !== undefined) out.seen = finding.seen;
  if (finding.saved !== undefined) out.saved = finding.saved;
  return out;
}

export function feedOut(items: readonly Finding[], nextCursor: string | null, detail: Detail): { data: Record<string, unknown>; summary: string } {
  const findings = items.map((f) => findingOut(f, detail));
  const data = { findings, count: findings.length, next_cursor: nextCursor };
  let summary: string;
  if (items.length === 0) {
    summary = "No current findings for these topics yet. Follow more topics in the app, or start research on a question.";
  } else {
    const lines = items.slice(0, 5).map((f) => `- ${FINDING_KIND_LABEL[f.kind]}: ${f.title}${f.topic ? ` (${f.topic.name})` : ""}`);
    summary = `${plural(items.length, "current finding", "current findings")}${nextCursor ? " on this page" : ""}:\n${lines.join("\n")}`;
  }
  return { data, summary };
}

/* ------------------------------------------------------------------------------------------------
 * Research
 * ---------------------------------------------------------------------------------------------- */

const FINISHED_RUN = new Set(["complete", "partial", "failed", "cancelled"]);

export function isRunFinished(run: Pick<RunView, "status">): boolean {
  return FINISHED_RUN.has(run.status);
}

function statsOut(stats: RunView["stats"]): Record<string, number> {
  return {
    searches: stats.searches,
    posts_seen: stats.posts_seen,
    relevant_posts: stats.relevant,
    breakouts: stats.breakouts,
    high_performers: stats.high_performers,
    emerging: stats.emerging,
    discussions: stats.discussions,
    proven_examples: stats.proven,
    creators: stats.creators,
  };
}

export function reportOut(report: Report, detail: Detail): Record<string, unknown> {
  const evidence = postsOut(report.evidence, detail, REPORT_POSTS_SUMMARY);
  if (detail === "full") {
    return {
      headline: report.headline,
      answer: report.answer,
      confidence: report.confidence,
      key_findings: report.key_findings,
      patterns: report.patterns,
      trends: report.trends,
      audience: report.audience,
      debates: report.debates,
      opportunities: report.opportunities,
      creators: report.creators,
      limitations: report.limitations,
      followups: report.followups,
      evidence: evidence.posts,
      window: report.window,
      generated_at: report.generated_at,
    };
  }
  const omitted: string[] = [];
  if (report.audience.length > 0) omitted.push(`audience (${report.audience.length})`);
  if (report.debates.length > 0) omitted.push(`debates (${report.debates.length})`);
  if (report.creators.length > 0) omitted.push(`creators (${report.creators.length})`);
  if (evidence.omitted > 0) omitted.push(`${evidence.omitted} more cited posts`);
  return {
    headline: report.headline,
    answer: report.answer,
    confidence: report.confidence,
    key_findings: report.key_findings,
    patterns: report.patterns.map((p) => ({ name: p.name, kind: p.kind, observed: p.observed, strength: p.strength, independent_creators: p.independent_creators, evidence: p.evidence })),
    trends: report.trends.map((t) => ({ name: t.name, status: t.status, basis: t.basis, independent_creators: t.independent_creators, evidence: t.evidence })),
    opportunities: report.opportunities.map((o) => ({ title: o.title, hook: o.hook, format: o.format, evidence: o.evidence })),
    limitations: report.limitations,
    followups: report.followups,
    evidence: evidence.posts,
    window: report.window,
    left_out: omitted,
  };
}

export function runOut(run: RunView, detail: Detail): Record<string, unknown> {
  const finished = isRunFinished(run);
  const lastStep = run.progress.length > 0 ? run.progress[run.progress.length - 1] : null;
  const out: Record<string, unknown> = {
    run_id: run.id,
    session_id: run.sessionId,
    question: detail === "full" ? run.question : clip(run.question, 300),
    depth: run.depth,
    status: run.status,
    phase: run.phase,
    finished,
    /** What it is doing right now; null once finished. */
    now: !finished && lastStep ? lastStep.label : null,
    stats: statsOut(run.stats),
    created_at: run.createdAt,
    started_at: run.startedAt,
    completed_at: run.completedAt,
    error: run.error,
    report: run.report ? reportOut(run.report, detail) : null,
  };
  if (detail === "full") {
    out.progress = run.progress.map((s) => ({ step: s.label, status: s.status, detail: s.detail, at: s.at }));
    out.understood = run.brief;
    out.quality = run.quality;
  }
  return out;
}

export function runSummary(run: RunView): string {
  switch (run.status) {
    case "queued":
      return "The research is waiting to start. Call get_research again with wait_seconds to collect the report.";
    case "running": {
      const step = run.progress.length > 0 ? run.progress[run.progress.length - 1].label : null;
      return `The research is still running${step ? ` (${step})` : ""}. Call get_research again with wait_seconds to collect the report.`;
    }
    case "failed":
      return run.error?.message ?? "This research could not be completed.";
    case "cancelled":
      return "This research was stopped before it finished.";
    case "complete":
    case "partial": {
      if (!run.report) return "The research has finished.";
      const r = run.report;
      const proof = r.evidence.filter((e) => e.role === "example").length;
      const lead = run.status === "partial" ? "The research finished with part of what it set out to find. " : "";
      return (
        `${lead}${r.headline}\n\n${r.answer}\n\nConfidence: ${r.confidence}. Based on ${plural(r.evidence.length, "cited post", "cited posts")}, ` +
        `${plural(proof, "proven example", "proven examples")}.`
      );
    }
  }
}

function answerOut(answer: AnswerData, detail: Detail): Record<string, unknown> {
  const posts = postsOut(answer.evidence, detail, POSTS_PER_ANSWER);
  const out: Record<string, unknown> = {
    text: answer.text,
    from_existing_evidence: answer.from_existing_evidence,
    followups: answer.followups,
    posts: posts.posts,
  };
  if (posts.omitted > 0) out.posts_not_shown = posts.omitted;
  return out;
}

function messageOut(message: MessageView, detail: Detail): Record<string, unknown> {
  const out: Record<string, unknown> = {
    message_id: message.id,
    from: message.role === "user" ? "you" : "legiit_intelligence",
    kind: message.kind,
    text: message.text,
    status: message.status,
    created_at: message.createdAt,
  };
  if (message.runId) out.run_id = message.runId;
  if (message.answer) out.answer = answerOut(message.answer, detail);
  if (message.draft) out.draft_id = message.draft.id;
  return out;
}

/** The latest exchange: the most recent question of the customer and everything after it. */
function latestExchange(messages: readonly MessageView[]): MessageView[] {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].role === "user") return messages.slice(i);
  }
  return messages.slice(-2);
}

export function sessionOut(session: SessionView, detail: Detail): Record<string, unknown> {
  const latestRun = session.runs.length > 0 ? session.runs[session.runs.length - 1] : null;
  const out: Record<string, unknown> = {
    session_id: session.id,
    title: session.title,
    status: session.status,
    finished: session.busy === null,
    working_on: session.busy ? { run_id: session.busy.runId, message_id: session.busy.messageId } : null,
    latest_run: latestRun ? runOut(latestRun, detail) : null,
    latest_exchange: latestExchange(session.messages).map((m) => messageOut(m, detail)),
    created_at: session.createdAt,
  };
  if (detail === "full") {
    out.messages = session.messages.map((m) => messageOut(m, "full"));
    out.runs = session.runs.map((r) => ({ run_id: r.id, question: r.question, depth: r.depth, status: r.status, created_at: r.createdAt, completed_at: r.completedAt }));
  }
  return out;
}

export function sessionSummary(session: SessionView): string {
  if (session.busy) {
    return "Still working on the latest question in this conversation. Call get_research again with the session_id and wait_seconds.";
  }
  const exchange = latestExchange(session.messages);
  const reply = [...exchange].reverse().find((m) => m.role === "assistant");
  const latestRun = session.runs.length > 0 ? session.runs[session.runs.length - 1] : null;
  if (reply?.kind === "answer" && reply.answer) return reply.answer.text;
  if (latestRun && (reply === undefined || reply.kind === "report" || reply.runId === latestRun.id)) return runSummary(latestRun);
  if (reply) return reply.text;
  return latestRun ? runSummary(latestRun) : "This conversation has no replies yet.";
}

/* ------------------------------------------------------------------------------------------------
 * Drafts
 * ---------------------------------------------------------------------------------------------- */

export function draftOut(draft: DraftView, detail: Detail): Record<string, unknown> {
  const out: Record<string, unknown> = {
    draft_id: draft.id,
    session_id: draft.sessionId,
    kind: draft.kind,
    kind_label: DRAFT_KIND_LABEL[draft.kind],
    platform: draft.platform,
    platform_label: draft.platform ? DRAFT_PLATFORM_LABEL[draft.platform] : null,
    title: draft.title,
    status: draft.status,
    finished: draft.status !== "pending",
    created_at: draft.createdAt,
  };
  if (draft.status === "failed") out.error = { code: "failed", message: "We couldn't write this content. Please ask again." };
  if (draft.content) {
    const posts = postsOut(draft.content.evidence, detail, POSTS_PER_ANSWER);
    out.items = draft.content.items.map((item) => ({ label: item.label, body: item.body, notes: item.notes, evidence: item.evidence }));
    out.rationale = draft.content.rationale;
    out.posts = posts.posts;
    if (posts.omitted > 0) out.posts_not_shown = posts.omitted;
  }
  return out;
}

export function draftSummary(draft: DraftView): string {
  if (draft.status === "pending") return "The content is still being written. Call get_draft again with wait_seconds.";
  if (draft.status === "failed" || !draft.content) return "We couldn't write this content. Please ask again.";
  const items = draft.content.items;
  const first = items[0];
  return `${DRAFT_KIND_LABEL[draft.kind]}: ${plural(items.length, "item", "items")} ready.\n\n${first.label}:\n${clip(first.body, 600)}${items.length > 1 ? "\n\n(The rest are in the data.)" : ""}`;
}

/* ------------------------------------------------------------------------------------------------
 * Creator reports
 * ---------------------------------------------------------------------------------------------- */

function creatorStatsOut(stats: CreatorReport["stats"], detail: Detail): Record<string, unknown> {
  const base: Record<string, unknown> = {
    window_days: stats.window_days,
    posts_read: stats.posts_read,
    posts_measured: stats.posts_measured,
    median_views: stats.median_views,
    best_views: stats.best_views,
    median_engagement_rate: stats.median_engagement_rate,
    breakouts: stats.breakout_count,
    high_performers: stats.high_performer_count,
    emerging: stats.emerging_count,
    posts_per_week: stats.posts_per_week,
    followers: stats.follower_count,
    followers_observed_at: stats.followers_observed_at,
    follower_change: stats.follower_change,
  };
  if (detail === "full") {
    base.posts_settled = stats.posts_settled;
    base.posts_without_views = stats.posts_without_views;
    base.originals_share = stats.originals_share;
    base.consistency = stats.consistency;
    base.follower_change_note = stats.follower_change_note;
    base.views_per_follower = stats.reach_per_follower;
    base.top_formats = stats.top_formats;
    base.usual_results = stats.usual
      ? {
          reliability: stats.usual.reliability,
          based_on_posts: stats.usual.sample_size,
          median_views: stats.usual.median_views,
          window_days: stats.usual.window_days,
          computed_at: stats.usual.computed_at,
        }
      : null;
  }
  return base;
}

export function creatorReportOut(view: CreatorReportView, detail: Detail): Record<string, unknown> {
  const finished = view.status === "complete" || view.status === "failed";
  const out: Record<string, unknown> = {
    report_id: view.id,
    handle: view.handle,
    status: view.status,
    finished,
    now: view.stage,
    created_at: view.createdAt,
    completed_at: view.completedAt,
    error: view.error ? { code: "failed", message: view.error } : null,
    report: null,
  };
  const r = view.report;
  if (!r) return out;
  const top = postsOut(r.top_posts, detail, CREATOR_TOP_POSTS_SUMMARY);
  const report: Record<string, unknown> = {
    handle: r.handle,
    profile: {
      display_name: r.profile.display_name,
      followers: r.profile.followers,
      following: r.profile.following,
      followers_observed_at: r.profile.followers_observed_at,
      url: r.profile.url,
      ...(detail === "full" ? { bio: r.profile.bio } : {}),
    },
    grade: r.grade,
    score: r.score,
    grade_reason: r.grade_reason,
    measured_parts: r.dimensions.map((d) =>
      detail === "full"
        ? { key: d.key, label: d.label, measured: d.measured, score: d.score, value: d.value, weight: d.weight, explanation: d.explanation }
        : { key: d.key, label: d.label, measured: d.measured, score: d.score, explanation: d.explanation },
    ),
    stats: creatorStatsOut(r.stats, detail),
    top_posts: top.posts,
    assessment: r.assessment
      ? detail === "full"
        ? r.assessment
        : { headline: r.assessment.headline, summary: r.assessment.summary, recommendations: r.assessment.recommendations }
      : null,
    limitations: r.limitations,
    observed_at: r.observed_at,
    generated_at: r.generated_at,
  };
  if (top.omitted > 0) report.top_posts_not_shown = top.omitted;
  out.report = report;
  return out;
}

export function creatorReportSummary(view: CreatorReportView): string {
  switch (view.status) {
    case "queued":
    case "running":
      return `The report on @${view.handle} is being prepared${view.stage ? ` (${view.stage})` : ""}. Call get_creator_report again with wait_seconds.`;
    case "failed":
      return view.error ?? `We couldn't prepare a report on @${view.handle}.`;
    case "complete": {
      const r = view.report;
      if (!r) return `The report on @${view.handle} is ready.`;
      const grade = r.grade ? `Grade ${r.grade}${r.score !== null ? ` (${Math.round(r.score)}/100)` : ""}` : `No grade: ${r.grade_reason ?? "not enough measured posts"}`;
      const lead = r.assessment ? ` ${sentence(r.assessment.headline)}` : "";
      return `@${r.handle}: ${grade}.${lead} Based on ${plural(r.stats.posts_measured, "measured post", "measured posts")} from the last ${r.stats.window_days} days.`;
    }
  }
}

/* ------------------------------------------------------------------------------------------------
 * Saved items
 * ---------------------------------------------------------------------------------------------- */

export function savedOut(item: SavedItemView): Record<string, unknown> {
  const base = { saved_item_id: item.id, kind: item.kind, note: item.note, tags: item.tags, saved_at: item.savedAt };
  switch (item.kind) {
    case "post": {
      const p = item.post;
      if (p.state === "available") {
        // Labelled by the class name of the saved post itself (Low reach included).
        return { ...base, state: p.state, post: postOut(p.evidence, "summary", { classLabel: p.classLabel }) };
      }
      if (p.state === "measuring") {
        return { ...base, state: p.state, post: { post_id: p.postId, url: p.url, author: { handle: p.handle, display_name: p.displayName }, text: clip(p.text, POST_TEXT_SUMMARY), posted_at: p.postedAt }, message: p.message };
      }
      return { ...base, state: p.state, post_id: p.postId, message: p.message };
    }
    case "finding": {
      const f = item.finding;
      if (f.state === "current") return { ...base, state: f.state, finding: findingOut(f.finding, "summary") };
      if (f.state === "no_longer_current") return { ...base, state: f.state, finding_id: f.findingId, title: f.title, message: f.message };
      return { ...base, state: f.state, finding_id: f.findingId, message: f.message };
    }
    case "research": {
      const r = item.research;
      if (r.state === "available") return { ...base, state: r.state, session_id: r.sessionId, title: r.title, latest_run: r.lastRun ? { run_id: r.lastRun.id, status: r.lastRun.status } : null };
      return { ...base, state: r.state, session_id: r.sessionId, message: r.message };
    }
    case "draft": {
      const d = item.draft;
      if (d.state === "available") return { ...base, state: d.state, draft_id: d.draftId, title: d.title, status: d.status };
      return { ...base, state: d.state, draft_id: d.draftId, message: d.message };
    }
  }
}

export function savedSummary(item: SavedItemView): string {
  switch (item.kind) {
    case "post": {
      const p = item.post;
      if (p.state === "available") return `Saved the post by @${p.evidence.handle} (${p.classLabel}) to your library.`;
      if (p.state === "measuring") return `Saved the post by @${p.handle} to your library. ${p.message}`;
      return `Saved to your library. ${p.message}`;
    }
    case "finding":
      return item.finding.state === "current" ? `Saved the finding “${item.finding.finding.title}” to your library.` : `Saved to your library. ${item.finding.message}`;
    case "research":
      return item.research.state === "available" ? `Saved the research “${item.research.title}” to your library.` : `Saved to your library. ${item.research.message}`;
    case "draft":
      return item.draft.state === "available" ? `Saved “${item.draft.title}” to your library.` : `Saved to your library. ${item.draft.message}`;
  }
}

/* ------------------------------------------------------------------------------------------------
 * Usage
 * ---------------------------------------------------------------------------------------------- */

export type AllowanceIn = { kind: string; limit: number | null; used: number; remaining: number | null; resetAt: Date };

const ALLOWANCE_KEY: Record<string, string> = {
  research: "research_runs",
  deepResearch: "deep_research_runs",
  followUps: "follow_ups",
  grades: "creator_reports",
  drafts: "drafts",
  apiResearch: "api_and_mcp_research_runs",
};

export function usageOut(
  allowances: readonly AllowanceIn[],
  reads: { limit: number; used: number; remaining: number; resetAt: Date },
  requests: { limit: number; remaining: number; resetAt: Date } | null,
): { data: Record<string, unknown>; summary: string } {
  const today: Record<string, { limit: number | null; used: number; remaining: number | null }> = {};
  for (const a of allowances) {
    const key = ALLOWANCE_KEY[a.kind];
    if (key) today[key] = { limit: a.limit, used: a.used, remaining: a.remaining };
  }
  today.reads_of_unmeasured_posts = { limit: reads.limit, used: reads.used, remaining: reads.remaining };
  const resets = allowances[0]?.resetAt ?? reads.resetAt;
  const data: Record<string, unknown> = {
    today,
    daily_allowances_reset_at: resets.toISOString(),
    requests_this_minute: requests ? { limit: requests.limit, remaining: requests.remaining, resets_at: requests.resetAt.toISOString() } : null,
  };
  const left = (key: string, label: string) => {
    const a = today[key];
    if (!a) return null;
    return a.remaining === null ? `${label}: no daily limit` : `${label}: ${a.remaining} of ${a.limit} left`;
  };
  const lines = [
    left("research_runs", "Research runs"),
    left("api_and_mcp_research_runs", "Research runs through the API or MCP"),
    left("deep_research_runs", "Deep dives"),
    left("follow_ups", "Follow-ups"),
    left("creator_reports", "Creator reports"),
    left("drafts", "Drafts"),
    left("reads_of_unmeasured_posts", "Saves of posts we haven't measured yet"),
  ].filter((l): l is string => l !== null);
  return { data, summary: `Today (resets at midnight UTC):\n${lines.map((l) => `- ${l}`).join("\n")}` };
}
