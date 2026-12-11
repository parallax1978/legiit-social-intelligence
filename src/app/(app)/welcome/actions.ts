"use server";

import { refresh } from "next/cache";
import { redirect } from "next/navigation";
import { after } from "next/server";
import { z } from "zod";
import { getActor } from "@/lib/auth/actor";
import { updateProfile } from "@/lib/auth/profile";
import { loginPath } from "@/lib/auth/redirects";
import { AppError } from "@/lib/errors";
import { logEvent } from "@/lib/events";
import { followTopicById, skipOnboarding, submitInterests } from "@/lib/feed/topics";
import { requestWorkerRun } from "@/lib/jobs";
import { isResearchError } from "@/lib/research/errors";
import type { ActionResult, TopicFormState } from "@/components/today/action-types";

/**
 * Onboarding (/welcome): the customer describes what they create (handed to the onboarding
 * service, which turns it into topics and starts research), picks suggested topics, or skips.
 * The description is private: it is passed to the service and never logged.
 */

const UNEXPECTED = "That did not work just now. Please try again in a moment.";
const SIGNED_OUT = "Your session has ended. Sign in again to continue.";

async function unexpected(err: unknown, action: string): Promise<string> {
  const code = err instanceof AppError ? err.code : err instanceof Error ? err.name : "error";
  await logEvent("warn", "app.welcome", `An onboarding action failed: ${action}`, { code }, "welcome_action_failed");
  return UNEXPECTED;
}

function kickAfterResponse(): void {
  after(async () => {
    await requestWorkerRun();
  });
}

/** "What do you create, and for whom?" — hand the answer over and go to the dashboard. */
export async function submitInterestsAction(_previous: TopicFormState, formData: FormData): Promise<TopicFormState> {
  const raw = formData.get("interests");
  const text = typeof raw === "string" ? raw : "";
  const actor = await getActor();
  if (!actor) redirect(loginPath({ next: "/welcome" }));
  try {
    await submitInterests(actor, text);
  } catch (err) {
    const message = isResearchError(err) ? err.message : await unexpected(err, "submit interests");
    return { status: "error", message, value: text };
  }
  kickAfterResponse();
  redirect("/today");
}

/** "Skip for now": the dashboard shows what is popular until topics are added. */
export async function skipWelcomeAction(): Promise<void> {
  const actor = await getActor();
  if (!actor) redirect(loginPath({ next: "/welcome" }));
  try {
    await skipOnboarding(actor);
  } catch (err) {
    // Skipping is a preference; the dashboard works either way.
    await unexpected(err, "skip");
  }
  redirect("/today");
}

const idSchema = z.string().uuid();

/** Follow a suggested topic from the welcome page. Following one counts as having set up. */
export async function followFromWelcomeAction(topicId: string): Promise<ActionResult> {
  const id = idSchema.safeParse(topicId);
  if (!id.success) return { ok: false, message: "That topic could not be found." };
  const actor = await getActor();
  if (!actor) return { ok: false, message: SIGNED_OUT };
  try {
    const result = await followTopicById(actor, id.data);
    if (result.status === "followed" && result.research === "started") kickAfterResponse();
    const updated = await updateProfile(actor, { onboarding_status: "completed" });
    if (!updated.ok) await logEvent("warn", "app.welcome", "Could not mark onboarding as done", {}, "welcome_status_failed");
    refresh();
    return { ok: true, message: result.status === "followed" ? `Following ${result.topic.name}.` : "Following." };
  } catch (err) {
    return { ok: false, message: isResearchError(err) ? err.message : await unexpected(err, "follow topic") };
  }
}
