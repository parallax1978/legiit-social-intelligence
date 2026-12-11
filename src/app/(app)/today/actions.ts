"use server";

import { refresh } from "next/cache";
import { redirect } from "next/navigation";
import { after } from "next/server";
import { z } from "zod";
import { getActor, type Actor } from "@/lib/auth/actor";
import { loginPath } from "@/lib/auth/redirects";
import { AppError } from "@/lib/errors";
import { logEvent } from "@/lib/events";
import { markSeen, dismissFinding, restoreFinding } from "@/lib/feed/state";
import { addTopic, followTopicById, removeTopic, type AddTopicResult } from "@/lib/feed/topics";
import { requestWorkerRun } from "@/lib/jobs";
import { isResearchError } from "@/lib/research/errors";
import { saveFinding, unsaveByTarget } from "@/lib/saved";
import type { ActionResult, TopicFormState } from "@/components/today/action-types";
import { askQuestion, draftFromFinding, type IdeaInput } from "./research";

/**
 * Server actions of the Intelligence dashboard. Every action resolves the signed-in customer
 * itself and hands the resource id to the data layer, which enforces ownership and every rule;
 * nothing the browser sends is trusted beyond that id (and, for briefing ideas, the idea's own
 * wording, which only ever reaches the customer's own private draft).
 */

const SIGNED_OUT = "Your session has ended. Sign in again to continue.";
const UNEXPECTED = "That did not work just now. Please try again in a moment.";

const idSchema = z.string().uuid();

/** A customer-safe failure: data-layer messages are written for customers; anything else is not shown. */
async function failure(err: unknown, action: string): Promise<{ ok: false; message: string }> {
  if (isResearchError(err)) return { ok: false, message: err.message };
  // Only the error's kind is recorded: messages can carry text that must not reach shared logs.
  const code = err instanceof AppError ? err.code : err instanceof Error ? err.name : "error";
  await logEvent("warn", "app.today", `A dashboard action failed: ${action}`, { code }, "today_action_failed");
  return { ok: false, message: UNEXPECTED };
}

/** Start the background worker after the response, so queued research begins promptly. */
function kickAfterResponse(): void {
  after(async () => {
    await requestWorkerRun();
  });
}

async function withActor(action: string, work: (actor: Actor) => Promise<ActionResult>): Promise<ActionResult> {
  const actor = await getActor();
  if (!actor) return { ok: false, message: SIGNED_OUT };
  try {
    return await work(actor);
  } catch (err) {
    return failure(err, action);
  }
}

/* Findings ------------------------------------------------------------------------------------ */

export async function saveFindingAction(findingId: string): Promise<ActionResult> {
  const id = idSchema.safeParse(findingId);
  if (!id.success) return { ok: false, message: "We couldn't find that finding." };
  return withActor("save finding", async (actor) => {
    await saveFinding(actor, id.data, { source: "app" });
    return { ok: true, message: "Saved." };
  });
}

export async function unsaveFindingAction(findingId: string): Promise<ActionResult> {
  const id = idSchema.safeParse(findingId);
  if (!id.success) return { ok: false, message: "We couldn't find that finding." };
  return withActor("unsave finding", async (actor) => {
    await unsaveByTarget(actor, { kind: "finding", id: id.data });
    return { ok: true, message: "Removed from Saved." };
  });
}

export async function dismissFindingAction(findingId: string): Promise<ActionResult> {
  const id = idSchema.safeParse(findingId);
  if (!id.success) return { ok: false, message: "We couldn't find that finding." };
  return withActor("hide finding", async (actor) => {
    const done = await dismissFinding(actor, id.data);
    return done ? { ok: true, message: "Hidden from your dashboard." } : { ok: false, message: "This finding is no longer available." };
  });
}

export async function restoreFindingAction(findingId: string): Promise<ActionResult> {
  const id = idSchema.safeParse(findingId);
  if (!id.success) return { ok: false, message: "We couldn't find that finding." };
  return withActor("restore finding", async (actor) => {
    await restoreFinding(actor, id.data);
    return { ok: true, message: "Back on your dashboard." };
  });
}

const seenSchema = z.array(z.string().uuid()).max(100);

/** Records that findings were shown (their first showing is never moved). Quiet by design. */
export async function markSeenAction(findingIds: string[]): Promise<ActionResult> {
  const ids = seenSchema.safeParse(findingIds);
  if (!ids.success || ids.data.length === 0) return { ok: true };
  return withActor("mark seen", async (actor) => {
    await markSeen(actor, ids.data);
    return { ok: true };
  });
}

/* Topics -------------------------------------------------------------------------------------- */

function addedMessage(result: AddTopicResult): string {
  if (result.status === "queued") return "Thanks. We're turning that into topics to follow; they'll appear here shortly.";
  const name = result.topic.name;
  if (result.alreadyFollowing) return `You already follow ${name}.`;
  if (result.research === "started") return `Following ${name}. We've started researching it.`;
  if (result.research === "recent") return `Following ${name}. It was researched recently, so findings will appear shortly.`;
  return `Following ${name}. Research on it starts with the next scheduled round.`;
}

export async function addTopicAction(_previous: TopicFormState, formData: FormData): Promise<TopicFormState> {
  const raw = formData.get("topic");
  const text = typeof raw === "string" ? raw : "";
  const actor = await getActor();
  if (!actor) return { status: "error", message: SIGNED_OUT, value: text };
  try {
    const result = await addTopic(actor, text);
    if (result.status === "queued" || result.research === "started") kickAfterResponse();
    refresh();
    return { status: "ok", message: addedMessage(result), value: "" };
  } catch (err) {
    const failed = await failure(err, "add topic");
    return { status: "error", message: failed.message, value: text };
  }
}

export async function followTopicAction(topicId: string): Promise<ActionResult> {
  const id = idSchema.safeParse(topicId);
  if (!id.success) return { ok: false, message: "That topic could not be found." };
  return withActor("follow topic", async (actor) => {
    const result = await followTopicById(actor, id.data);
    if (result.status === "followed" && result.research === "started") kickAfterResponse();
    refresh();
    return { ok: true, message: addedMessage(result) };
  });
}

export async function removeTopicAction(topicId: string): Promise<ActionResult> {
  const id = idSchema.safeParse(topicId);
  if (!id.success) return { ok: false, message: "That topic could not be found." };
  return withActor("remove topic", async (actor) => {
    await removeTopic(actor, id.data);
    refresh();
    return { ok: true, message: "Stopped following." };
  });
}

/* Ask anything -------------------------------------------------------------------------------- */

export async function askAction(_previous: TopicFormState, formData: FormData): Promise<TopicFormState> {
  const raw = formData.get("question");
  const question = typeof raw === "string" ? raw : "";
  const actor = await getActor();
  if (!actor) redirect(loginPath({ next: "/today" }));
  let sessionId: string;
  try {
    sessionId = (await askQuestion(actor, question)).sessionId;
  } catch (err) {
    const failed = await failure(err, "ask");
    return { status: "error", message: failed.message, value: question };
  }
  kickAfterResponse();
  redirect(`/research/${sessionId}`);
}

/* Draft this ---------------------------------------------------------------------------------- */

const ideaSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    summary: z.string().trim().max(700).nullable(),
    hook: z.string().trim().max(400).nullable(),
    format: z.string().trim().max(200).nullable(),
  })
  .nullable();

/**
 * Start drafting content from a finding (an idea for you, or a briefing idea that rests on it),
 * then open the draft. `idea` is the briefing idea's own wording, when the draft comes from one.
 */
export async function draftAction(findingId: string, idea: IdeaInput | null): Promise<ActionResult> {
  const id = idSchema.safeParse(findingId);
  const parsedIdea = ideaSchema.safeParse(idea);
  if (!id.success || !parsedIdea.success) return { ok: false, message: "Choose an idea to build on." };
  const actor = await getActor();
  if (!actor) return { ok: false, message: SIGNED_OUT };
  let draftId: string;
  try {
    draftId = (await draftFromFinding(actor, id.data, parsedIdea.data)).draftId;
  } catch (err) {
    return failure(err, "draft");
  }
  kickAfterResponse();
  redirect(`/today/drafts/${draftId}`);
}
