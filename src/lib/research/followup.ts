import "server-only";
import { z } from "zod";
import type { Actor } from "@/lib/auth/actor";
import { isUuid } from "@/lib/corpus";
import { isRetryable } from "@/lib/errors";
import { logEvent } from "@/lib/events";
import type { JobContext } from "@/lib/jobs/types";
import { consumeAllowance, refundAllowance } from "@/lib/limits";
import type { Database } from "@/lib/supabase/database.types";
import { svc, unwrap, unwrapOne, unwrapRows } from "@/lib/supabase/service";
import { answerFollowUp, routeMessage, type CallContext, type CallOrigin } from "@/lib/xai";
import { actorForUser } from "./allowance";
import { SessionContextSchema, emptySessionContext, type SessionContext } from "./context";
import { createDraft } from "./content";
import { cleanFollowups, referencesIn, stripUnknownRefs } from "./engine/enforce";
import { clip } from "./engine/fallback";
import { isResearchError } from "./errors";
import { referencedEvidence } from "./evidence";
import { addTextSupport, removeUnsupported, supportFromEvidence } from "./figures";
import { loadFocus } from "./runs";
import { startResearch, type SessionOrigin } from "./sessions";
import { AnswerDataSchema, DRAFT_KIND_LABEL, DraftKindSchema, DraftPlatformSchema, ReportSchema, type DraftKind, type DraftPlatform, type Report } from "./types";

/**
 * A follow-up message in a conversation that already has research (job `research.followup`).
 *
 * The message is routed: answered from the evidence the conversation already holds, turned into a
 * new investigation in the same conversation, or turned into content. Each paid step's outcome is
 * stored on the customer's message before the next one starts, so a retried job never pays for a
 * step twice and never takes or gives back an allowance twice.
 */

type MessageRow = Database["intel"]["Tables"]["research_messages"]["Row"];
type SessionRow = Database["intel"]["Tables"]["research_sessions"]["Row"];

const HISTORY_TURNS = 6;
const FAILED_REPLY = "I couldn't answer that just now. Please try again in a moment.";
const DRAFT_FAILED_REPLY = "We couldn't write these drafts just now. Please try again in a moment.";
const DRAFT_GONE_REPLY = "These drafts were deleted before they were finished.";

const CALL_ORIGIN: Record<SessionOrigin, CallOrigin> = { app: "user", api: "api", mcp: "mcp", extension: "extension" };

const StoredRouteSchema = z.object({
  route: z.enum(["answer", "research", "content"]),
  research_question: z.string().nullable(),
  content: z
    .object({
      kind: DraftKindSchema,
      platform: DraftPlatformSchema,
      request: z.string(),
      count: z.number().int().min(1).max(31).nullable(),
    })
    .nullable(),
});
type StoredRoute = z.infer<typeof StoredRouteSchema>;

/** What the job has already done for this message (stored on the customer's own message). */
const StateSchema = z.object({
  route: StoredRouteSchema.nullable().catch(null).default(null),
  /** The follow-up unit was given back (the message became new research). */
  refunded: z.boolean().catch(false).default(false),
  /** A drafts unit was taken for this message. */
  drafts_taken: z.boolean().catch(false).default(false),
  draft_id: z.string().nullable().catch(null).default(null),
});
type State = z.infer<typeof StateSchema>;

export type FollowUpSummary =
  | { skipped: "not_found" | "not_pending" | "answered" | "no_conversation" | "no_account" }
  | { route: "answer" | "research" | "content"; refused?: string }
  | { route: "failed"; code: string };

function asOrigin(value: string): SessionOrigin {
  return (["app", "api", "mcp", "extension"] as const).find((o) => o === value) ?? "app";
}

function errorCode(err: unknown): string {
  if (err instanceof Error && "code" in err && typeof err.code === "string") return err.code;
  return "error";
}

async function setStatus(message: MessageRow, status: "complete" | "failed"): Promise<void> {
  unwrap(
    await svc().from("research_messages").update({ status }).eq("id", message.id).eq("user_id", message.user_id).eq("status", "pending").select("id"),
    "update message status",
  );
}

async function saveState(message: MessageRow, state: State): Promise<void> {
  unwrap(
    await svc().from("research_messages").update({ data: JSON.parse(JSON.stringify(state)) }).eq("id", message.id).eq("user_id", message.user_id).select("id"),
    "save follow-up progress",
  );
}

async function reply(message: MessageRow, kind: "answer" | "notice" | "content", content: string, data: Record<string, unknown>, status: "complete" | "pending", now: Date): Promise<string> {
  const row = unwrapOne(
    await svc()
      .from("research_messages")
      .insert({
        session_id: message.session_id,
        user_id: message.user_id,
        role: "assistant",
        kind,
        content,
        data: JSON.parse(JSON.stringify({ ...data, reply_to: message.id })),
        status,
      })
      .select("id")
      .single(),
    "post reply",
  );
  unwrap(
    await svc().from("research_sessions").update({ last_message_at: now.toISOString() }).eq("id", message.session_id).eq("user_id", message.user_id).select("id"),
    "touch conversation",
  );
  return row.id;
}

async function hasReply(message: MessageRow): Promise<boolean> {
  const rows = unwrapRows(
    await svc().from("research_messages").select("id").eq("session_id", message.session_id).eq("user_id", message.user_id).eq("role", "assistant").eq("data->>reply_to", message.id).limit(1),
    "check reply",
  );
  return rows.length > 0;
}

async function loadReport(userId: string, runId: string | null): Promise<Report | null> {
  if (!runId || !isUuid(runId)) return null;
  const row = unwrap(await svc().from("research_runs").select("report").eq("id", runId).eq("user_id", userId).maybeSingle(), "load conversation report");
  const parsed = ReportSchema.safeParse(row?.report);
  return parsed.success ? parsed.data : null;
}

function sanitizeRoute(route: { route: string; research_question: string | null; content: { kind: string; platform: string; request: string; count: number | null } | null }, text: string): StoredRoute {
  if (route.route === "content") {
    const kind: DraftKind = DraftKindSchema.catch("post").parse(route.content?.kind);
    const platform: DraftPlatform = DraftPlatformSchema.catch("any").parse(route.content?.platform);
    const count = route.content?.count;
    return {
      route: "content",
      research_question: null,
      content: {
        kind,
        platform,
        request: clip(route.content?.request?.trim() || text, 1000),
        count: typeof count === "number" && Number.isInteger(count) && count >= 1 && count <= 31 ? count : null,
      },
    };
  }
  const question = route.research_question?.trim() ?? "";
  return { route: route.route === "research" ? "research" : "answer", research_question: question.length >= 3 ? clip(question, 2000) : null, content: null };
}

/** Route and answer one follow-up message. Idempotent: a message that is no longer waiting is left alone. */
export async function runFollowUp(messageId: string, ctx: JobContext, now: Date): Promise<FollowUpSummary> {
  if (!isUuid(messageId)) return { skipped: "not_found" };
  const message = unwrap(await svc().from("research_messages").select("*").eq("id", messageId).maybeSingle(), "load follow-up");
  if (!message) return { skipped: "not_found" };
  if (message.role !== "user" || message.status !== "pending" || message.run_id !== null) return { skipped: "not_pending" };
  if (await hasReply(message)) {
    // An earlier attempt already replied; only the status change was lost. A pending draft reply is
    // completed by the content job — or here, when that job already finished before the reply existed.
    const pendingReplies = unwrapRows(
      await svc().from("research_messages").select("id, data").eq("session_id", message.session_id).eq("user_id", message.user_id).eq("data->>reply_to", message.id).eq("status", "pending"),
      "check pending reply",
    );
    let waiting = false;
    for (const pending of pendingReplies) {
      const draftId = pending.data && typeof pending.data === "object" && !Array.isArray(pending.data) ? pending.data["draft_id"] : null;
      if (typeof draftId !== "string" || !(await settleContentReply(message, pending.id, draftId))) waiting = true;
    }
    if (!waiting) await setStatus(message, "complete");
    return { skipped: "answered" };
  }
  const session = unwrap(
    await svc().from("research_sessions").select("*").eq("id", message.session_id).eq("user_id", message.user_id).maybeSingle(),
    "load conversation",
  );
  if (!session) {
    await setStatus(message, "failed");
    return { skipped: "no_conversation" };
  }
  const actor = await actorForUser(message.user_id);
  if (!actor) {
    await setStatus(message, "failed");
    return { skipped: "no_account" };
  }

  const state: State = StateSchema.parse(message.data ?? {});
  try {
    const parsedContext = SessionContextSchema.safeParse(session.context);
    const context: SessionContext = parsedContext.success ? parsedContext.data : emptySessionContext();
    const report = await loadReport(message.user_id, context.last_run_id);
    const call: CallContext = { origin: CALL_ORIGIN[asOrigin(session.origin)], userId: message.user_id, runId: null, jobId: ctx.job.id, signal: ctx.signal };

    if (!state.route) {
      const routed = await routeMessage(call, {
        model: ctx.policy.models.light,
        message: message.content,
        context: {
          brief: context.brief,
          summary: context.summary,
          evidenceIndex: context.evidence_index.map((e) => ({ alias: e.alias, handle: e.handle, classification: e.classification, gist: e.gist })),
          hasReport: report !== null,
        },
      });
      state.route = sanitizeRoute(routed.data, message.content);
      await saveState(message, state);
    }

    const route = state.route;
    if (route.route === "answer") {
      if (await answerFromEvidence(message, context, report, call, ctx, now)) return { route: "answer" };
      // The evidence in hand cannot answer it: remember that, so a retry does not pay to ask again.
      state.route = { ...route, route: "research" };
      await saveState(message, state);
    }
    if (route.route === "content" && route.content) return await contentReply(actor, message, session, route.content, state, now);
    return await researchReply(actor, message, session, route.research_question, state, ctx, now);
  } catch (err) {
    if (isRetryable(err) && !ctx.isLastAttempt) throw err;
    const code = errorCode(err);
    await logEvent("warn", "research.followup", "A follow-up message could not be answered", { messageId: message.id, code }, code);
    await reply(message, "notice", FAILED_REPLY, {}, "complete", now);
    await setStatus(message, "failed");
    if (!state.refunded) await refundQuietly(actor, "followUps");
    if (state.drafts_taken && !state.draft_id) await refundQuietly(actor, "drafts");
    return { route: "failed", code };
  }
}

async function refundQuietly(actor: Actor, kind: "followUps" | "drafts"): Promise<void> {
  try {
    await refundAllowance(actor, kind);
  } catch (err) {
    await logEvent("warn", "research.followup", "An allowance unit could not be returned", { kind, code: errorCode(err) });
  }
}

/** Answer from the posts the conversation already holds. False when that is not possible (new research is needed). */
async function answerFromEvidence(message: MessageRow, context: SessionContext, report: Report | null, call: CallContext, ctx: JobContext, now: Date): Promise<boolean> {
  const evidence = report?.evidence ?? [];
  if (evidence.length === 0) return false;
  const earlier = unwrapRows(
    await svc()
      .from("research_messages")
      .select("role, content, created_at")
      .eq("session_id", message.session_id)
      .eq("user_id", message.user_id)
      .lt("created_at", message.created_at)
      .order("created_at", { ascending: false })
      .limit(HISTORY_TURNS),
    "load conversation history",
  );
  const history = earlier
    .reverse()
    .filter((m) => m.content.trim().length > 0)
    .map((m) => ({ role: m.role === "assistant" ? ("assistant" as const) : ("user" as const), text: clip(m.content, 1500) }));

  const res = await answerFollowUp(call, {
    model: ctx.policy.models.synthesis,
    today: now.toISOString().slice(0, 10),
    message: message.content,
    brief: context.brief,
    summary: context.summary,
    evidence,
    history,
    focus: await loadFocus(message.user_id),
  });
  const draft = res.data;
  if (draft.needs_research) return false;

  const known = new Set(evidence.map((e) => e.alias));
  const support = supportFromEvidence(evidence);
  addTextSupport(support, message.content);
  const text = removeUnsupported(stripUnknownRefs(draft.text ?? "", known), support).text.trim();
  if (!text) return false;
  const aliases = [...new Set([...(draft.evidence ?? []).map((a) => a.trim().toUpperCase()), ...referencesIn(text)])].filter((a) => known.has(a));
  const data = AnswerDataSchema.parse({
    text,
    evidence: referencedEvidence(evidence, aliases),
    from_existing_evidence: true,
    followups: cleanFollowups(draft.followups ?? [], support),
  });
  await reply(message, "answer", text, data, "complete", now);
  await setStatus(message, "complete");
  return true;
}

/** Turn the message into a new investigation in the same conversation. */
async function researchReply(
  actor: Actor,
  message: MessageRow,
  session: SessionRow,
  researchQuestion: string | null,
  state: State,
  ctx: JobContext,
  now: Date,
): Promise<FollowUpSummary> {
  if (!state.refunded) {
    // New research uses its own allowance, not a follow-up.
    state.refunded = true;
    await saveState(message, state);
    await refundQuietly(actor, "followUps");
  }
  const question = researchQuestion && researchQuestion.length >= 3 ? researchQuestion : message.content;
  try {
    await startResearch(actor, { question, sessionId: session.id, origin: asOrigin(session.origin), replyTo: message.id }, { now, policy: ctx.policy });
    return { route: "research" };
  } catch (err) {
    if (!isResearchError(err)) throw err;
    await reply(message, "notice", err.message, {}, "complete", now);
    await setStatus(message, "complete");
    return { route: "research", refused: err.code };
  }
}

/** Turn the message into a draft; the content job completes the reply. */
async function contentReply(
  actor: Actor,
  message: MessageRow,
  session: SessionRow,
  spec: NonNullable<StoredRoute["content"]>,
  state: State,
  now: Date,
): Promise<FollowUpSummary> {
  if (!state.draft_id) {
    if (!state.drafts_taken) {
      const allowance = await consumeAllowance(actor, "drafts");
      if (!allowance.allowed) {
        await reply(message, "notice", allowance.message ?? "You have used today's drafts. They reset at midnight UTC.", {}, "complete", now);
        await setStatus(message, "complete");
        return { route: "content", refused: "allowance_reached" };
      }
      state.drafts_taken = true;
      await saveState(message, state);
    }
    try {
      const { draftId } = await createDraft(
        actor,
        { kind: spec.kind, platform: spec.platform, request: spec.request, count: spec.count ?? undefined, sessionId: session.id },
        { allowanceTaken: true, now },
      );
      state.draft_id = draftId;
      await saveState(message, state);
    } catch (err) {
      if (!isResearchError(err)) throw err;
      state.drafts_taken = false;
      await saveState(message, state);
      await refundQuietly(actor, "drafts");
      await reply(message, "notice", err.message, {}, "complete", now);
      await setStatus(message, "complete");
      return { route: "content", refused: err.code };
    }
  }
  const draftId = state.draft_id as string;
  const replyId = await reply(message, "content", DRAFT_KIND_LABEL[spec.kind], { draft_id: draftId }, "pending", now);

  // The draft may already be finished (the content job can run before this reply exists).
  if (await settleContentReply(message, replyId, draftId)) await setStatus(message, "complete");
  return { route: "content" };
}

/**
 * Close a pending "content" reply whose draft is no longer being written (finished, failed or
 * deleted). False while the draft is still pending: the content job closes the reply then.
 */
async function settleContentReply(message: MessageRow, replyId: string, draftId: string): Promise<boolean> {
  const draft = isUuid(draftId)
    ? unwrap(await svc().from("content_drafts").select("status, title, content").eq("id", draftId).eq("user_id", message.user_id).maybeSingle(), "check draft")
    : null;
  if (draft && draft.status === "pending") return false;
  let text = DRAFT_GONE_REPLY;
  if (draft?.status === "ready") text = draft.title;
  else if (draft) {
    // The content job's own customer-safe note says why (too close to the posts, research gone…).
    const note = draft.content && typeof draft.content === "object" && !Array.isArray(draft.content) ? draft.content["note"] : null;
    text = typeof note === "string" && note.trim() ? note : DRAFT_FAILED_REPLY;
  }
  unwrap(
    await svc()
      .from("research_messages")
      .update({ status: draft?.status === "ready" ? "complete" : "failed", content: text })
      .eq("id", replyId)
      .eq("user_id", message.user_id)
      .eq("status", "pending")
      .select("id"),
    "settle draft reply",
  );
  return true;
}
