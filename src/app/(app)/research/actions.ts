"use server";

import { refresh } from "next/cache";
import { redirect } from "next/navigation";
import { after } from "next/server";
import { z } from "zod";
import { getActor, type Actor } from "@/lib/auth/actor";
import { loginPath } from "@/lib/auth/redirects";
import { AppError } from "@/lib/errors";
import { logEvent } from "@/lib/events";
import { requestWorkerRun } from "@/lib/jobs";
import { createDraft } from "@/lib/research/content";
import { isResearchError } from "@/lib/research/errors";
import { cancelRun, deleteSession, getRunView, markRunViewed, postMessage, renameSession, startResearch } from "@/lib/research/sessions";
import { DraftKindSchema, DraftPlatformSchema } from "@/lib/research/types";
import type { ResearchDepth } from "@/lib/research/views";
import { saveResearch, unsaveByTarget } from "@/lib/saved";
import { createShare, revokeShare } from "@/lib/share";
import type { ActionResult, ResearchFormState, ShareResult } from "@/components/research/types";
import { DEPTHS, questionParts, resetSentence } from "@/components/research/wording";

/**
 * Server actions of the Research workspace. Every action resolves the signed-in customer itself
 * and hands the resource id to the data layer, which enforces ownership and every rule (allowances,
 * a confirmed email, research in progress). Nothing the browser sends is trusted beyond that id and
 * the customer's own words, which only ever reach the customer's own conversation.
 *
 * Starting research, a follow-up or content never wakes the worker by itself: each of those
 * actions asks for a worker run after the response is sent.
 */

const AREA = "app.research";
const SIGNED_OUT = "Your session has ended. Sign in again to continue.";
const UNEXPECTED = "That did not work just now. Please try again in a moment.";
const NOT_FOUND = "We couldn't find that research.";
const DEFAULT_INVESTIGATION = "What made this post perform the way it did, and what can I learn from it?";
const DAY_MS = 86_400_000;

const idSchema = z.string().uuid();

/** Start the background worker after the response, so queued work begins promptly. */
function kickAfterResponse(): void {
  after(async () => {
    await requestWorkerRun();
  });
}

/**
 * A customer-safe failure line. Data-layer messages are written for customers; anything else is
 * replaced by a generic line and only the error's kind is recorded (messages can carry private text).
 * `daily` adds when today's allowance comes back.
 */
async function failureMessage(err: unknown, action: string, daily = false): Promise<string> {
  if (isResearchError(err)) {
    if (daily && err.code === "allowance_reached") {
      const now = new Date();
      const resetsAt = new Date((Math.floor(now.getTime() / DAY_MS) + 1) * DAY_MS);
      return `${err.message} ${resetSentence(resetsAt, now)}`;
    }
    return err.message;
  }
  const code = err instanceof AppError ? err.code : err instanceof Error ? err.name : "error";
  await logEvent("warn", AREA, `A research action failed: ${action}`, { code }, "research_action_failed");
  return UNEXPECTED;
}

async function withActor<T extends ActionResult>(action: string, work: (actor: Actor) => Promise<T>, opts: { daily?: boolean } = {}): Promise<T | ActionResult> {
  const actor = await getActor();
  if (!actor) return { ok: false, message: SIGNED_OUT };
  try {
    return await work(actor);
  } catch (err) {
    return { ok: false, message: await failureMessage(err, action, opts.daily) };
  }
}

function text(formData: FormData, name: string): string {
  const raw = formData.get(name);
  return typeof raw === "string" ? raw : "";
}

function depthOf(formData: FormData): ResearchDepth | undefined {
  const raw = text(formData, "depth");
  return DEPTHS.find((d) => d === raw);
}

/* Starting research ----------------------------------------------------------------------------- */

/** The composer on /research: a question, a depth and (for now, only) X. Opens the new conversation. */
export async function startResearchAction(_previous: ResearchFormState, formData: FormData): Promise<ResearchFormState> {
  const question = text(formData, "question");
  const platform = text(formData, "platform") || "x";
  if (platform !== "x") {
    return { status: "error", message: "Research covers X for now. Instagram, TikTok, YouTube and Facebook are in development.", value: question };
  }
  if (question.trim().length < 3) return { status: "error", message: "Please write your question (at least a few words).", value: question };
  const actor = await getActor();
  if (!actor) redirect(loginPath({ next: "/research" }));
  let sessionId: string;
  try {
    sessionId = (await startResearch(actor, { question, depth: depthOf(formData), origin: "app" })).sessionId;
  } catch (err) {
    return { status: "error", message: await failureMessage(err, "start research", true), value: question };
  }
  kickAfterResponse();
  redirect(`/research/${sessionId}`);
}

/** "Investigate a post": a link to one post on X, with an optional question about it. */
export async function investigatePostAction(_previous: ResearchFormState, formData: FormData): Promise<ResearchFormState> {
  const postUrl = text(formData, "postUrl").trim();
  const asked = text(formData, "question");
  if (postUrl === "") return { status: "error", message: "Paste the link to a post on X.", value: asked, extra: postUrl };
  const actor = await getActor();
  if (!actor) redirect(loginPath({ next: "/research" }));
  let sessionId: string;
  try {
    const question = asked.trim() === "" ? DEFAULT_INVESTIGATION : asked;
    sessionId = (await startResearch(actor, { question, postUrl, depth: depthOf(formData), origin: "app" })).sessionId;
  } catch (err) {
    return { status: "error", message: await failureMessage(err, "investigate post", true), value: asked, extra: postUrl };
  }
  kickAfterResponse();
  redirect(`/research/${sessionId}`);
}

/* Inside a conversation ------------------------------------------------------------------------- */

/** A follow-up question. Answered from the evidence in hand, or with new research when it needs it. */
export async function followUpAction(sessionId: string, message: string): Promise<ActionResult> {
  const id = idSchema.safeParse(sessionId);
  if (!id.success) return { ok: false, message: NOT_FOUND };
  if (typeof message !== "string" || message.trim() === "") return { ok: false, message: "Write your question first." };
  return withActor(
    "follow-up",
    async (actor) => {
      await postMessage(actor, id.data, message);
      kickAfterResponse();
      refresh();
      return { ok: true, message: "Sent. The answer will appear below." };
    },
    { daily: true },
  );
}

const contentSchema = z.object({
  kind: DraftKindSchema,
  platform: DraftPlatformSchema.optional(),
  request: z.string().max(4000),
});

/** Original content built on this conversation's latest report. */
export async function createContentAction(sessionId: string, input: { kind: string; platform?: string; request: string }): Promise<ActionResult> {
  const id = idSchema.safeParse(sessionId);
  if (!id.success) return { ok: false, message: NOT_FOUND };
  const parsed = contentSchema.safeParse(input);
  if (!parsed.success) return { ok: false, message: "Choose what to create and the platform it is for." };
  return withActor(
    "create content",
    async (actor) => {
      await createDraft(actor, { kind: parsed.data.kind, platform: parsed.data.platform, request: parsed.data.request, sessionId: id.data });
      kickAfterResponse();
      refresh();
      return { ok: true, message: "We're writing it now. It will appear below." };
    },
    { daily: true },
  );
}

/** Stop research that is still in progress. */
export async function cancelRunAction(runId: string): Promise<ActionResult> {
  const id = idSchema.safeParse(runId);
  if (!id.success) return { ok: false, message: NOT_FOUND };
  return withActor("stop research", async (actor) => {
    const stopped = await cancelRun(actor, id.data);
    refresh();
    return stopped ? { ok: true, message: "Research stopped." } : { ok: false, message: "This research had already finished." };
  });
}

/**
 * Ask the same question again in the same conversation, at the same depth or the one given
 * (a deeper look after a partial report).
 */
export async function retryRunAction(runId: string, depth?: ResearchDepth): Promise<ActionResult> {
  const id = idSchema.safeParse(runId);
  if (!id.success) return { ok: false, message: NOT_FOUND };
  const chosen = depth === undefined ? undefined : DEPTHS.find((d) => d === depth);
  if (depth !== undefined && !chosen) return { ok: false, message: "Choose a quick look, a standard investigation or a deep dive." };
  return withActor(
    "retry research",
    async (actor) => {
      const run = await getRunView(actor, id.data);
      if (!run || !run.sessionId) return { ok: false, message: NOT_FOUND };
      const { text: question, postUrl } = questionParts(run.question);
      await startResearch(actor, { question, postUrl: postUrl ?? undefined, depth: chosen ?? run.depth, sessionId: run.sessionId, origin: "app" });
      kickAfterResponse();
      refresh();
      return { ok: true, message: "Research started again." };
    },
    { daily: true },
  );
}

/** Remember that a finished report has been seen (so no "ready" email is sent for it). Quiet. */
export async function markViewedAction(runId: string): Promise<ActionResult> {
  const id = idSchema.safeParse(runId);
  if (!id.success) return { ok: true };
  return withActor("mark viewed", async (actor) => {
    await markRunViewed(actor, id.data);
    return { ok: true };
  });
}

/* Save, share, rename, delete ------------------------------------------------------------------- */

export async function saveSessionAction(sessionId: string): Promise<ActionResult> {
  const id = idSchema.safeParse(sessionId);
  if (!id.success) return { ok: false, message: NOT_FOUND };
  return withActor("save research", async (actor) => {
    await saveResearch(actor, id.data, { source: "app" });
    return { ok: true, message: "Saved. You'll find it in Saved." };
  });
}

export async function unsaveSessionAction(sessionId: string): Promise<ActionResult> {
  const id = idSchema.safeParse(sessionId);
  if (!id.success) return { ok: false, message: NOT_FOUND };
  return withActor("unsave research", async (actor) => {
    await unsaveByTarget(actor, { kind: "research", id: id.data });
    return { ok: true, message: "Removed from Saved." };
  });
}

/** Create (or return the existing) public link to a finished report. */
export async function shareRunAction(runId: string): Promise<ShareResult> {
  const id = idSchema.safeParse(runId);
  if (!id.success) return { ok: false, message: NOT_FOUND };
  return withActor("share research", async (actor) => {
    const share = await createShare(actor, { kind: "research", runId: id.data });
    return { ok: true, url: share.url, token: share.token, message: "Your link is ready." };
  });
}

export async function revokeShareAction(token: string): Promise<ShareResult> {
  if (typeof token !== "string" || token.length < 8 || token.length > 200) return { ok: false, message: "We couldn't find that link." };
  return withActor("turn off link", async (actor) => {
    await revokeShare(actor, token);
    return { ok: true, message: "The link no longer works." };
  });
}

export async function renameSessionAction(sessionId: string, title: string): Promise<ActionResult> {
  const id = idSchema.safeParse(sessionId);
  if (!id.success) return { ok: false, message: NOT_FOUND };
  if (typeof title !== "string") return { ok: false, message: "Please write a title." };
  return withActor("rename research", async (actor) => {
    await renameSession(actor, id.data, title);
    refresh();
    return { ok: true, message: "Renamed." };
  });
}

/** Delete a conversation for good. From inside it, go back to the list. */
export async function deleteSessionAction(sessionId: string, opts: { leave?: boolean } = {}): Promise<ActionResult> {
  const id = idSchema.safeParse(sessionId);
  if (!id.success) return { ok: false, message: NOT_FOUND };
  const actor = await getActor();
  if (!actor) return { ok: false, message: SIGNED_OUT };
  try {
    await deleteSession(actor, id.data);
  } catch (err) {
    return { ok: false, message: await failureMessage(err, "delete research") };
  }
  if (opts.leave) redirect("/research");
  refresh();
  return { ok: true, message: "Deleted." };
}
