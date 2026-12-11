"use server";

import { refresh } from "next/cache";
import { after } from "next/server";
import { runAgentNow, setAgentEnabled, setAgentInterval, setAgentPaused } from "@/lib/admin/agents";
import { currentTime } from "@/lib/admin/clock";
import { applyPresetAsOperator, savePolicySection, setPause } from "@/lib/admin/controls";
import { grantAllowance } from "@/lib/admin/customers";
import { decideRemovalRequest, releaseQuarantinedPost, setTopicActive } from "@/lib/admin/data";
import { recheckProviderKey } from "@/lib/admin/health";
import { parseInterval } from "@/lib/admin/policy-fields";
import { retryJob, stopRun } from "@/lib/admin/queue";
import type { ActionResult } from "@/lib/admin/types";
import { requireAdmin, type Actor } from "@/lib/auth/actor";
import { describeError } from "@/lib/errors";
import { logEvent } from "@/lib/events";
import { requestWorkerRun } from "@/lib/jobs";

/**
 * Server actions of the operator console. Each one is `(previous, formData) => Promise<ActionResult>`
 * for `useActionState`. Every action checks again that the caller is an operator (anyone else gets
 * "not found"), then calls the console's data layer, which checks once more, does the change and
 * writes the audit row. The page is then rendered again with the new state.
 */

function text(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value.trim() : "";
}

function done(result: { ok: boolean; message: string; fieldErrors?: Record<string, string> }, values?: Record<string, string>): ActionResult {
  if (result.ok) refresh();
  return {
    status: result.ok ? "ok" : "error",
    message: result.message,
    fieldErrors: result.fieldErrors,
    values: result.ok ? undefined : values,
  };
}

/** Run one operator change; an unexpected failure becomes a plain message (and an event), never a crash. */
async function operatorAction(name: string, work: (actor: Actor) => Promise<ActionResult>): Promise<ActionResult> {
  const actor = await requireAdmin();
  try {
    return await work(actor);
  } catch (err) {
    await logEvent("error", "admin", `The console action "${name}" failed`, { error: describeError(err) }, "admin_action_failed");
    return { status: "error", message: "That did not work. Nothing was changed, or only part of it: reload the page to see the current state." };
  }
}

/* Controls ------------------------------------------------------------------------------------ */

export async function applyPresetAction(_previous: ActionResult, formData: FormData): Promise<ActionResult> {
  return operatorAction("apply preset", async (actor) => done(await applyPresetAsOperator(actor, text(formData, "preset"), currentTime())));
}

export async function setPauseAction(_previous: ActionResult, formData: FormData): Promise<ActionResult> {
  return operatorAction("set pause", async (actor) => done(await setPause(actor, text(formData, "pause"), text(formData, "value") === "on")));
}

export async function savePolicySectionAction(_previous: ActionResult, formData: FormData): Promise<ActionResult> {
  return operatorAction("save settings", async (actor) => {
    const values: Record<string, string> = {};
    for (const [key, value] of formData.entries()) if (typeof value === "string" && key !== "section") values[key] = value;
    const result = await savePolicySection(actor, text(formData, "section"), (name) => {
      const value = formData.get(name);
      return typeof value === "string" ? value : null;
    });
    return done(result, values);
  });
}

/* Agents -------------------------------------------------------------------------------------- */

export async function setAgentPausedAction(_previous: ActionResult, formData: FormData): Promise<ActionResult> {
  return operatorAction("pause agent", async (actor) => done(await setAgentPaused(actor, text(formData, "agent"), text(formData, "paused") === "1", currentTime())));
}

export async function setAgentEnabledAction(_previous: ActionResult, formData: FormData): Promise<ActionResult> {
  return operatorAction("switch agent", async (actor) => done(await setAgentEnabled(actor, text(formData, "agent"), text(formData, "enabled") === "1", currentTime())));
}

export async function setAgentIntervalAction(_previous: ActionResult, formData: FormData): Promise<ActionResult> {
  return operatorAction("change agent interval", async (actor) => {
    const raw = text(formData, "minutes");
    const parsed = parseInterval(raw);
    if (!parsed.ok) return { status: "error", message: parsed.error, fieldErrors: { minutes: parsed.error }, values: { minutes: raw } };
    return done(await setAgentInterval(actor, text(formData, "agent"), parsed.value, currentTime()), { minutes: raw });
  });
}

export async function runAgentNowAction(_previous: ActionResult, formData: FormData): Promise<ActionResult> {
  return operatorAction("run agent now", async (actor) => {
    const result = await runAgentNow(actor, text(formData, "agent"), currentTime());
    if (result.ok) after(() => requestWorkerRun());
    return done(result);
  });
}

/* Queue --------------------------------------------------------------------------------------- */

export async function retryJobAction(_previous: ActionResult, formData: FormData): Promise<ActionResult> {
  return operatorAction("retry job", async (actor) => {
    const result = await retryJob(actor, text(formData, "jobId"));
    if (result.ok) after(() => requestWorkerRun());
    return done(result);
  });
}

export async function stopRunAction(_previous: ActionResult, formData: FormData): Promise<ActionResult> {
  return operatorAction("stop run", async (actor) => done(await stopRun(actor, text(formData, "runId"), currentTime())));
}

/* Customers ----------------------------------------------------------------------------------- */

export async function grantAllowanceAction(_previous: ActionResult, formData: FormData): Promise<ActionResult> {
  return operatorAction("grant allowance", async (actor) => {
    const raw = text(formData, "amount");
    const amount = /^\d{1,4}$/.test(raw) ? Number(raw) : Number.NaN;
    return done(await grantAllowance(actor, { userId: text(formData, "userId"), kind: text(formData, "kind"), amount }, currentTime()), { amount: raw });
  });
}

/* Data ---------------------------------------------------------------------------------------- */

export async function setTopicActiveAction(_previous: ActionResult, formData: FormData): Promise<ActionResult> {
  return operatorAction("change topic", async (actor) => done(await setTopicActive(actor, text(formData, "topicId"), text(formData, "active") === "1", currentTime())));
}

export async function releasePostAction(_previous: ActionResult, formData: FormData): Promise<ActionResult> {
  return operatorAction("release post", async (actor) => done(await releaseQuarantinedPost(actor, text(formData, "postId"), currentTime())));
}

export async function decideRemovalAction(_previous: ActionResult, formData: FormData): Promise<ActionResult> {
  return operatorAction("decide removal request", async (actor) =>
    done(await decideRemovalRequest(actor, text(formData, "requestId"), text(formData, "decision"), currentTime())),
  );
}

/* Health -------------------------------------------------------------------------------------- */

export async function recheckProviderKeyAction(_previous: ActionResult, _formData: FormData): Promise<ActionResult> {
  void _formData;
  return operatorAction("check provider key", async (actor) => {
    const check = await recheckProviderKey(actor, currentTime());
    refresh();
    return { status: check.ok ? "ok" : "error", message: check.detail };
  });
}
