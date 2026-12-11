import "server-only";
import type { Actor } from "@/lib/auth/actor";
import { isUuid } from "@/lib/corpus";
import { env } from "@/lib/env";
import { canonicalPostUrl, parsePostUrl } from "@/lib/intel/snowflake";
import { cleanText } from "@/lib/intel/validate";
import { cancelJobsForRun, enqueue } from "@/lib/jobs/queue";
import { PRIORITY } from "@/lib/jobs/types";
import { consumeAllowance, listAllowances, refundAllowance, type Allowance, type AllowanceKind } from "@/lib/limits";
import type { Policy } from "@/lib/settings/policy";
import { getPolicy } from "@/lib/settings/store";
import type { Database } from "@/lib/supabase/database.types";
import { svc, unwrap, unwrapOne, unwrapRows } from "@/lib/supabase/service";
import { refundResearchAllowance, returnResearchAllowance, takeResearchAllowance } from "./allowance";
import { SessionContextSchema, type DepthName } from "./context";
import { decodeCursor, encodeCursor, loadDraftViews } from "./content";
import { enqueueRunJob, runJobKey } from "./dispatch";
import { clip } from "./engine/fallback";
import { ResearchError } from "./errors";
import { cancelRunRow, createRun, isLive, mapRun, type Run, type RunOrigin } from "./runs";
import { AnswerDataSchema, RunPhaseSchema, RunStatusSchema } from "./types";
import type { AllowanceView, MessageView, ResearchDepth, RunView, SessionSummary, SessionView } from "./views";

/**
 * Conversations and investigations as a customer drives them: starting research, follow-up
 * messages, the read models the Research workspace, the REST API and the MCP server render, and
 * the housekeeping (cancel, rename, archive, delete, allowances).
 *
 * Every function takes the customer's Actor first and only ever touches that customer's rows:
 * reads go through `actor.db` filtered by `actor.userId`, writes go through the service client
 * after the ownership check. Somebody else's conversation behaves exactly like one that does not
 * exist. Errors are `ResearchError`s whose message can be shown as written.
 */

export type SessionOrigin = "app" | "api" | "mcp" | "extension";

type SessionRow = Database["intel"]["Tables"]["research_sessions"]["Row"];
type MessageRow = Database["intel"]["Tables"]["research_messages"]["Row"];
type RunRow = Database["intel"]["Tables"]["research_runs"]["Row"];

const QUESTION_MIN = 3;
const QUESTION_MAX = 2000;
const MESSAGE_MAX = 2000;
const TITLE_MAX = 120;
const LIST_MAX = 50;
const MESSAGES_MAX = 1000;

const ORIGINS: readonly SessionOrigin[] = ["app", "api", "mcp", "extension"];
const DEPTHS: readonly ResearchDepth[] = ["quick", "standard", "deep"];
const RUN_ORIGIN: Record<SessionOrigin, RunOrigin> = { app: "user", api: "api", mcp: "mcp", extension: "extension" };
const LIVE_STATUSES = ["queued", "running"];

const NOT_FOUND_SESSION = "We couldn't find that conversation.";
const NOT_FOUND_RUN = "We couldn't find that investigation.";
const NOT_FOUND_MESSAGE = "We couldn't find that message.";
const BUSY = "I'm still working on your last message.";
const RUN_FAILED = "We couldn't finish this research. Please try again in a few minutes.";

function providerConfigured(): boolean {
  return env.fakeProvider() || env.xaiApiKey() !== null;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function asOrigin(value: string): SessionOrigin {
  return ORIGINS.find((o) => o === value) ?? "app";
}

async function ownSession(actor: Actor, sessionId: string): Promise<SessionRow | null> {
  if (!isUuid(sessionId)) return null;
  return unwrap(await actor.db.from("research_sessions").select("*").eq("id", sessionId).eq("user_id", actor.userId).maybeSingle(), "load conversation");
}

async function ownRunRow(actor: Actor, runId: string): Promise<RunRow | null> {
  if (!isUuid(runId)) return null;
  return unwrap(await actor.db.from("research_runs").select("*").eq("id", runId).eq("user_id", actor.userId).maybeSingle(), "load investigation");
}

async function touchSession(userId: string, sessionId: string, now: Date): Promise<void> {
  unwrap(await svc().from("research_sessions").update({ last_message_at: now.toISOString() }).eq("id", sessionId).eq("user_id", userId).select("id"), "touch conversation");
}

/* ------------------------------------------------------------------------------------------------
 * Starting research
 * ---------------------------------------------------------------------------------------------- */

export type StartResearchInput = {
  question: string;
  depth?: ResearchDepth;
  /** Continue this conversation; a new one is created when omitted. */
  sessionId?: string;
  origin: SessionOrigin;
  /** A post on X to investigate. */
  postUrl?: string;
  /** Email when the report is ready; defaults to the customer's email preference. */
  notify?: boolean;
  /** An existing pending message of the customer to attach the investigation to, instead of a new question message. */
  replyTo?: string;
};

export type StartResearchResult = { sessionId: string; runId: string; messageId: string };

/**
 * Accept a question and queue its investigation.
 *
 * Checks, in order: the input, a confirmed email address, the operator's pause, that research can
 * run at all, the conversation (when given), the number of investigations already in progress, and
 * last today's allowance — so a refused start never uses any. Anything that fails after the
 * allowance was taken gives it back.
 *
 * Never wakes the worker itself (it is also called from jobs); request code does that.
 * `opts.policy` lets a job pass the policy it already loaded.
 */
export async function startResearch(actor: Actor, input: StartResearchInput, opts: { now?: Date; policy?: Policy } = {}): Promise<StartResearchResult> {
  const now = opts.now ?? new Date();
  const asked = cleanText(input.question ?? "", QUESTION_MAX * 2);
  if (asked.length < QUESTION_MIN || asked.length > QUESTION_MAX) {
    throw new ResearchError("invalid_input", "Please ask a question between 3 and 2,000 characters long.");
  }
  if (input.depth !== undefined && !DEPTHS.includes(input.depth)) throw new ResearchError("invalid_input", "Choose a quick look, a standard investigation or a deep dive.");
  if (!ORIGINS.includes(input.origin)) throw new ResearchError("invalid_input", "This request came from a place research cannot be started from.");
  let question = asked;
  if (input.postUrl !== undefined && input.postUrl.trim() !== "") {
    const parsed = parsePostUrl(input.postUrl.trim());
    if (!parsed) throw new ResearchError("invalid_input", "That link isn't a post on X. Paste the link to a single post.");
    if (!asked.includes(parsed.id)) question = `${asked}\n${canonicalPostUrl(parsed.handle, parsed.id)}`;
  }

  if (!actor.emailVerified) throw new ResearchError("not_verified", "Please confirm your email address before starting research.");
  const policy = opts.policy ?? (await getPolicy());
  if (policy.pauses.userResearch) throw new ResearchError("paused", "New research is paused for a short while. Please try again later.");
  if (!providerConfigured()) throw new ResearchError("unavailable", "Research isn't available right now. Please try again later.");

  let session: SessionRow | null = null;
  if (input.sessionId !== undefined) {
    session = await ownSession(actor, input.sessionId);
    if (!session || session.status !== "active") throw new ResearchError("not_found", NOT_FOUND_SESSION);
  }
  let reply: MessageRow | null = null;
  if (input.replyTo !== undefined) {
    if (!session || !isUuid(input.replyTo)) throw new ResearchError("not_found", NOT_FOUND_MESSAGE);
    reply = unwrap(
      await actor.db.from("research_messages").select("*").eq("id", input.replyTo).eq("session_id", session.id).eq("user_id", actor.userId).maybeSingle(),
      "load message",
    );
    if (!reply || reply.role !== "user" || reply.status !== "pending" || reply.run_id !== null) throw new ResearchError("not_found", NOT_FOUND_MESSAGE);
  }

  const live = await actor.db.from("research_runs").select("id", { count: "exact", head: true }).eq("user_id", actor.userId).in("status", LIVE_STATUSES);
  unwrap(live, "count investigations in progress");
  const max = policy.usage.maxConcurrentRunsPerUser;
  if ((live.count ?? 0) >= max) {
    throw new ResearchError(
      "too_many_running",
      `You already have ${max} ${max === 1 ? "investigation" : "investigations"} in progress. Please wait for one to finish before starting another.`,
    );
  }

  const depthName: DepthName = input.depth ?? policy.research.defaultDepth;
  const runOrigin = RUN_ORIGIN[input.origin];
  await takeResearchAllowance(actor, depthName, runOrigin);

  const created: { sessionId?: string; messageId?: string; runId?: string } = {};
  try {
    let sessionId: string;
    if (session) sessionId = session.id;
    else {
      sessionId = unwrapOne(
        await svc()
          .from("research_sessions")
          .insert({ user_id: actor.userId, origin: input.origin, title: clip(asked.replace(/https?:\/\/\S+/g, " "), 60) || "New research", last_message_at: now.toISOString() })
          .select("id")
          .single(),
        "create conversation",
      ).id;
      created.sessionId = sessionId;
    }

    let messageId: string;
    if (reply) messageId = reply.id;
    else {
      messageId = unwrapOne(
        await svc()
          .from("research_messages")
          .insert({ session_id: sessionId, user_id: actor.userId, role: "user", kind: "question", content: question, status: "pending" })
          .select("id")
          .single(),
        "save question",
      ).id;
      created.messageId = messageId;
    }

    const notify = input.notify ?? (await researchNotifyPreference(actor));
    const runId = await createRun({ sessionId, userId: actor.userId, origin: runOrigin, question, depthName, policy, notifyOnComplete: notify });
    created.runId = runId;
    unwrap(
      await svc().from("research_messages").update({ run_id: runId }).eq("id", messageId).eq("user_id", actor.userId).select("id"),
      "link question to investigation",
    );
    await touchSession(actor.userId, sessionId, now);
    await enqueueRunJob({ id: runId, origin: runOrigin, userId: actor.userId, mission: null }, "research.plan", { runId }, { dedupeKey: runJobKey.plan(runId) });
    return { sessionId, runId, messageId };
  } catch (err) {
    await returnResearchAllowance(actor, depthName, runOrigin);
    await undoStart(actor.userId, created);
    throw err;
  }
}

/** Remove what a start that failed half-way had created. Never throws. */
async function undoStart(userId: string, created: { sessionId?: string; messageId?: string; runId?: string }): Promise<void> {
  try {
    if (created.sessionId) {
      // The conversation was new: removing it removes its message and investigation too.
      await svc().from("research_sessions").delete().eq("id", created.sessionId).eq("user_id", userId);
      return;
    }
    if (created.runId) await svc().from("research_runs").delete().eq("id", created.runId).eq("user_id", userId);
    if (created.messageId) await svc().from("research_messages").delete().eq("id", created.messageId).eq("user_id", userId);
  } catch (err) {
    console.error("[research] could not undo a failed start", err instanceof Error ? err.message : err);
  }
}

/** Whether the customer wants an email when research is ready (their saved preference; on by default). */
async function researchNotifyPreference(actor: Actor): Promise<boolean> {
  const result = await actor.db.from("email_preferences").select("research_complete, unsubscribed_all").eq("user_id", actor.userId).maybeSingle();
  if (result.error || !result.data) return true;
  return result.data.research_complete && !result.data.unsubscribed_all;
}

/* ------------------------------------------------------------------------------------------------
 * Follow-up messages
 * ---------------------------------------------------------------------------------------------- */

/**
 * A follow-up message in a conversation. Before the conversation has any finished research it is
 * simply a new question; afterwards it uses one follow-up from today's allowance and is answered by
 * the `research.followup` job (from the evidence in hand, new research, or new content).
 */
export async function postMessage(actor: Actor, sessionId: string, text: string, opts: { now?: Date; policy?: Policy } = {}): Promise<{ messageId: string }> {
  const now = opts.now ?? new Date();
  const body = cleanText(text ?? "", MESSAGE_MAX * 2);
  if (body.length < 1 || body.length > MESSAGE_MAX) throw new ResearchError("invalid_input", "Please write a message of up to 2,000 characters.");
  const session = await ownSession(actor, sessionId);
  if (!session || session.status !== "active") throw new ResearchError("not_found", NOT_FOUND_SESSION);
  if (await busyState(actor, session.id)) throw new ResearchError("not_ready", BUSY);

  const context = SessionContextSchema.safeParse(session.context);
  if (!context.success || !context.data.brief) {
    const started = await startResearch(actor, { question: body, sessionId: session.id, origin: asOrigin(session.origin) }, opts);
    return { messageId: started.messageId };
  }

  if (!actor.emailVerified) throw new ResearchError("not_verified", "Please confirm your email address before asking follow-up questions.");
  if (!providerConfigured()) throw new ResearchError("unavailable", "Follow-up questions aren't available right now. Please try again later.");
  const allowance = await consumeAllowance(actor, "followUps");
  if (!allowance.allowed) throw new ResearchError("allowance_reached", allowance.message ?? "You have used today's follow-up questions. They reset at midnight UTC.");

  let messageId: string | null = null;
  try {
    messageId = unwrapOne(
      await svc()
        .from("research_messages")
        .insert({ session_id: session.id, user_id: actor.userId, role: "user", kind: "question", content: body, status: "pending" })
        .select("id")
        .single(),
      "save follow-up",
    ).id;
    await enqueue("research.followup", { messageId }, { priority: PRIORITY.interactive, userId: actor.userId, dedupeKey: `followup:${messageId}`, paid: true });
    await touchSession(actor.userId, session.id, now);
    return { messageId };
  } catch (err) {
    try {
      await refundAllowance(actor, "followUps");
      if (messageId) await svc().from("research_messages").delete().eq("id", messageId).eq("user_id", actor.userId);
    } catch (undoErr) {
      console.error("[research] could not undo a failed follow-up", undoErr instanceof Error ? undoErr.message : undoErr);
    }
    throw err;
  }
}

/** The investigation and/or message still being worked on in a conversation, or null. */
async function busyState(actor: Actor, sessionId: string): Promise<SessionView["busy"]> {
  const [runs, pending] = await Promise.all([
    actor.db.from("research_runs").select("id, created_at").eq("session_id", sessionId).eq("user_id", actor.userId).in("status", LIVE_STATUSES).order("created_at", { ascending: false }),
    actor.db
      .from("research_messages")
      .select("id, run_id, created_at")
      .eq("session_id", sessionId)
      .eq("user_id", actor.userId)
      .eq("role", "user")
      .eq("status", "pending")
      .order("created_at", { ascending: false }),
  ]);
  const liveRuns = unwrapRows(runs, "check investigations in progress");
  const pendingMessages = unwrapRows(pending, "check pending messages");
  return busyFrom(
    liveRuns.map((r) => r.id),
    pendingMessages,
  );
}

function busyFrom(liveRunIds: readonly string[], pendingUserMessages: readonly { id: string; run_id: string | null }[]): SessionView["busy"] {
  const live = new Set(liveRunIds);
  const message = pendingUserMessages.find((m) => m.run_id === null || live.has(m.run_id)) ?? null;
  const runId = liveRunIds[0] ?? null;
  if (!runId && !message) return null;
  return { runId, messageId: message?.id ?? null };
}

/* ------------------------------------------------------------------------------------------------
 * Read models
 * ---------------------------------------------------------------------------------------------- */

function publicDepth(depth: DepthName): ResearchDepth {
  return depth === "background" ? "standard" : depth;
}

/** An investigation as the customer sees it: no costs, no provider detail, no internal errors. */
export function runView(run: Run): RunView {
  const finished = run.status === "complete" || run.status === "partial";
  return {
    id: run.id,
    sessionId: run.sessionId,
    question: run.question,
    depth: publicDepth(run.depthName),
    status: run.status,
    phase: run.phase,
    round: run.round,
    progress: run.progress,
    stats: run.stats,
    brief: run.brief
      ? { objective: run.brief.objective, mode: run.brief.mode, topic: run.brief.topic, window_days: run.brief.window_days, assumptions: run.brief.assumptions }
      : null,
    report: finished ? run.report : null,
    quality: finished ? run.quality : null,
    error: run.status === "failed" ? { code: run.error?.code === "time_limit" ? "time_limit" : "failed", message: run.error?.message || RUN_FAILED } : null,
    createdAt: run.createdAt.toISOString(),
    startedAt: run.startedAt ? run.startedAt.toISOString() : null,
    completedAt: run.completedAt ? run.completedAt.toISOString() : null,
  };
}

export async function getRunView(actor: Actor, runId: string): Promise<RunView | null> {
  const row = await ownRunRow(actor, runId);
  return row ? runView(mapRun(row)) : null;
}

function messageStatus(message: MessageRow, runs: ReadonlyMap<string, Run>): MessageView["status"] {
  const status = message.status === "complete" || message.status === "failed" ? message.status : "pending";
  if (status !== "pending" || message.role !== "user" || !message.run_id) return status;
  const run = runs.get(message.run_id);
  if (!run || isLive(run)) return status;
  return run.status === "failed" ? "failed" : "complete";
}

function dataField(data: MessageRow["data"], key: string): string | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const value = data[key];
  return typeof value === "string" ? value : null;
}

export async function getSessionView(actor: Actor, sessionId: string): Promise<SessionView | null> {
  const session = await ownSession(actor, sessionId);
  if (!session) return null;
  const [messageRows, runRows] = await Promise.all([
    actor.db
      .from("research_messages")
      .select("*")
      .eq("session_id", session.id)
      .eq("user_id", actor.userId)
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .limit(MESSAGES_MAX),
    actor.db.from("research_runs").select("*").eq("session_id", session.id).eq("user_id", actor.userId).order("created_at", { ascending: true }).order("id", { ascending: true }),
  ]);
  const messages = unwrapRows(messageRows, "load conversation messages");
  const runs = unwrapRows(runRows, "load conversation investigations").map(mapRun);
  const runById = new Map(runs.map((r) => [r.id, r]));
  const draftIds = messages.filter((m) => m.kind === "content").flatMap((m) => dataField(m.data, "draft_id") ?? []);
  const drafts = await loadDraftViews(actor, draftIds);

  const views: MessageView[] = messages.map((m) => {
    const answer = m.kind === "answer" ? AnswerDataSchema.safeParse(m.data) : null;
    const draftId = m.kind === "content" ? dataField(m.data, "draft_id") : null;
    return {
      id: m.id,
      role: m.role === "assistant" ? "assistant" : "user",
      kind: m.kind === "report" || m.kind === "answer" || m.kind === "content" || m.kind === "notice" ? m.kind : "question",
      text: m.content,
      status: messageStatus(m, runById),
      runId: m.run_id,
      answer: answer?.success ? answer.data : null,
      draft: draftId ? (drafts.get(draftId) ?? null) : null,
      createdAt: new Date(m.created_at).toISOString(),
    };
  });

  const liveRunIds = runs
    .filter(isLive)
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
    .map((r) => r.id);
  const pendingUser = messages.filter((m) => m.role === "user" && m.status === "pending").reverse();
  return {
    id: session.id,
    title: session.title,
    isSaved: session.is_saved,
    status: session.status === "archived" ? "archived" : "active",
    origin: asOrigin(session.origin),
    createdAt: new Date(session.created_at).toISOString(),
    messages: views,
    runs: runs.map(runView),
    busy: busyFrom(liveRunIds, pendingUser),
  };
}

export type ListSessionsOptions = {
  limit?: number;
  cursor?: string | null;
  /** Only saved (true) or only unsaved (false) conversations. */
  saved?: boolean;
  /** Defaults to "active". */
  status?: "active" | "archived";
};

/** The customer's conversations, most recently active first (keyset pagination). */
export async function listSessions(actor: Actor, opts: ListSessionsOptions = {}): Promise<{ items: SessionSummary[]; nextCursor: string | null }> {
  const limit = Math.min(Math.max(Math.floor(opts.limit ?? 20), 1), LIST_MAX);
  let query = actor.db
    .from("research_sessions")
    .select("id, title, is_saved, status, last_message_at, created_at")
    .eq("user_id", actor.userId)
    .eq("status", opts.status ?? "active");
  if (opts.saved !== undefined) query = query.eq("is_saved", opts.saved);
  if (opts.cursor) {
    const c = decodeCursor(opts.cursor);
    query = query.or(`last_message_at.lt."${c.at}",and(last_message_at.eq."${c.at}",id.lt.${c.id})`);
  }
  const rows = unwrapRows(await query.order("last_message_at", { ascending: false }).order("id", { ascending: false }).limit(limit + 1), "list conversations");
  const page = rows.slice(0, limit);
  if (page.length === 0) return { items: [], nextCursor: null };
  const ids = page.map((r) => r.id);

  const [questionRows, runRows] = await Promise.all([
    actor.db
      .from("research_messages")
      .select("session_id, content, created_at")
      .in("session_id", ids)
      .eq("user_id", actor.userId)
      .eq("role", "user")
      .order("created_at", { ascending: true })
      .limit(500),
    actor.db.from("research_runs").select("id, session_id, status, phase, created_at").in("session_id", ids).eq("user_id", actor.userId).order("created_at", { ascending: false }).limit(500),
  ]);
  const firstQuestion = new Map<string, string>();
  for (const q of unwrapRows(questionRows, "load conversation previews")) if (!firstQuestion.has(q.session_id)) firstQuestion.set(q.session_id, q.content);
  const lastRun = new Map<string, SessionSummary["lastRun"]>();
  for (const r of unwrapRows(runRows, "load latest investigations")) {
    if (!r.session_id || lastRun.has(r.session_id)) continue;
    lastRun.set(r.session_id, { id: r.id, status: RunStatusSchema.catch("failed").parse(r.status), phase: RunPhaseSchema.catch("done").parse(r.phase) });
  }
  for (const id of ids) {
    if (firstQuestion.has(id)) continue;
    const one = unwrap(
      await actor.db.from("research_messages").select("content").eq("session_id", id).eq("user_id", actor.userId).eq("role", "user").order("created_at", { ascending: true }).limit(1).maybeSingle(),
      "load conversation preview",
    );
    if (one) firstQuestion.set(id, one.content);
  }

  const items: SessionSummary[] = page.map((r) => ({
    id: r.id,
    title: r.title,
    isSaved: r.is_saved,
    status: r.status === "archived" ? "archived" : "active",
    preview: clip(oneLine(firstQuestion.get(r.id) ?? r.title), 140),
    lastRun: lastRun.get(r.id) ?? null,
    lastMessageAt: new Date(r.last_message_at).toISOString(),
    createdAt: new Date(r.created_at).toISOString(),
  }));
  const last = page[page.length - 1];
  return { items, nextCursor: rows.length > limit ? encodeCursor({ at: last.last_message_at, id: last.id }) : null };
}

/* ------------------------------------------------------------------------------------------------
 * Housekeeping
 * ---------------------------------------------------------------------------------------------- */

/**
 * Stop an investigation. Its queued steps are cancelled; the allowance comes back only when it had
 * not started searching. Returns false when it had already finished.
 */
export async function cancelRun(actor: Actor, runId: string, opts: { now?: Date } = {}): Promise<boolean> {
  const now = opts.now ?? new Date();
  const row = await ownRunRow(actor, runId);
  if (!row) throw new ResearchError("not_found", NOT_FOUND_RUN);
  const run = mapRun(row);
  if (!isLive(run)) return false;
  const cancelled = await cancelRunRow(run.id);
  await cancelJobsForRun(run.id);
  if (!cancelled) return false;
  // The phase was read before cancelling: a search that started in between means it did search.
  if (run.phase === "planning" && !(await searchStarted(run.id))) await refundResearchAllowance(run, now);
  unwrap(
    await svc().from("research_messages").update({ status: "complete" }).eq("run_id", run.id).eq("user_id", actor.userId).eq("role", "user").eq("status", "pending").select("id"),
    "close cancelled question",
  );
  return true;
}

/** True once a search of this investigation has run or is running (the customer's own run, checked by the caller). */
async function searchStarted(runId: string): Promise<boolean> {
  const rows = unwrapRows(await svc().from("run_searches").select("id").eq("run_id", runId).in("status", ["running", "done", "failed"]).limit(1), "check searches");
  return rows.length > 0;
}

export async function renameSession(actor: Actor, sessionId: string, title: string): Promise<void> {
  const clean = oneLine(cleanText(title ?? "", TITLE_MAX * 2));
  if (clean.length < 1 || clean.length > TITLE_MAX) throw new ResearchError("invalid_input", "Please use a title of up to 120 characters.");
  const session = await ownSession(actor, sessionId);
  if (!session) throw new ResearchError("not_found", NOT_FOUND_SESSION);
  unwrap(await svc().from("research_sessions").update({ title: clean }).eq("id", session.id).eq("user_id", actor.userId).select("id"), "rename conversation");
}

export async function archiveSession(actor: Actor, sessionId: string, archived: boolean): Promise<void> {
  const session = await ownSession(actor, sessionId);
  if (!session) throw new ResearchError("not_found", NOT_FOUND_SESSION);
  unwrap(
    await svc()
      .from("research_sessions")
      .update({ status: archived ? "archived" : "active" })
      .eq("id", session.id)
      .eq("user_id", actor.userId)
      .select("id"),
    "archive conversation",
  );
}

/**
 * Delete a conversation for good: its investigations are stopped first, links that shared it or
 * its investigations stop working, then the conversation, its messages and its investigations are
 * removed. Drafts made from it are kept (they stand on their own). Shared library rows (posts,
 * creators, topics, findings) are untouched.
 */
export async function deleteSession(actor: Actor, sessionId: string, opts: { now?: Date } = {}): Promise<void> {
  const now = opts.now ?? new Date();
  const session = await ownSession(actor, sessionId);
  if (!session) throw new ResearchError("not_found", NOT_FOUND_SESSION);
  const runs = unwrapRows(
    await actor.db.from("research_runs").select("id, status").eq("session_id", session.id).eq("user_id", actor.userId),
    "load conversation investigations",
  );
  for (const run of runs) {
    if (LIVE_STATUSES.includes(run.status)) await cancelRunRow(run.id);
    await cancelJobsForRun(run.id);
  }
  const pending = unwrapRows(
    await actor.db.from("research_messages").select("id").eq("session_id", session.id).eq("user_id", actor.userId).eq("role", "user").eq("status", "pending"),
    "load pending messages",
  );
  if (pending.length > 0) {
    const nowIso = now.toISOString();
    unwrap(
      await svc()
        .from("jobs")
        .update({ status: "cancelled", finished_at: nowIso, updated_at: nowIso })
        .in(
          "dedupe_key",
          pending.map((m) => `followup:${m.id}`),
        )
        .eq("status", "queued")
        .select("id"),
      "cancel follow-up jobs",
    );
  }
  unwrap(await svc().from("shares").delete().eq("user_id", actor.userId).eq("session_id", session.id).select("token"), "remove conversation links");
  const runIds = runs.map((r) => r.id);
  if (runIds.length > 0) unwrap(await svc().from("shares").delete().eq("user_id", actor.userId).in("run_id", runIds).select("token"), "remove investigation links");
  unwrap(await svc().from("research_sessions").delete().eq("id", session.id).eq("user_id", actor.userId).select("id"), "delete conversation");
}

/** Remember that the customer has seen a finished report (so the "ready" email is not sent). */
export async function markRunViewed(actor: Actor, runId: string, opts: { now?: Date } = {}): Promise<void> {
  const now = opts.now ?? new Date();
  const row = await ownRunRow(actor, runId);
  if (!row) throw new ResearchError("not_found", NOT_FOUND_RUN);
  if ((row.status !== "complete" && row.status !== "partial") || row.viewed_at) return;
  unwrap(
    await svc().from("research_runs").update({ viewed_at: now.toISOString() }).eq("id", row.id).eq("user_id", actor.userId).is("viewed_at", null).select("id"),
    "mark report viewed",
  );
}

function line(allowance: Allowance | undefined): AllowanceView["research"] {
  return allowance ? { used: allowance.used, limit: allowance.limit } : { used: 0, limit: null };
}

/** What the customer may still do today. */
export async function getAllowances(actor: Actor, opts: { now?: Date } = {}): Promise<AllowanceView> {
  const now = opts.now ?? new Date();
  const all = await listAllowances(actor);
  const by = new Map<AllowanceKind, Allowance>(all.map((a) => [a.kind, a]));
  const day = 86_400_000;
  const resetsAt = all[0]?.resetAt ?? new Date((Math.floor(now.getTime() / day) + 1) * day);
  return {
    research: line(by.get("research")),
    deepResearch: line(by.get("deepResearch")),
    followUps: line(by.get("followUps")),
    creatorReports: line(by.get("grades")),
    drafts: line(by.get("drafts")),
    resetsAt: resetsAt.toISOString(),
  };
}
