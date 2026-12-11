"use server";

import { refresh, updateTag } from "next/cache";
import { redirect } from "next/navigation";
import { after } from "next/server";
import { requireActor } from "@/lib/auth/actor";
import type { FormState } from "@/lib/auth/form-state";
import { parseHandle } from "@/lib/creators/handles";
import { leaveRankings } from "@/lib/creators/rankings";
import { requestCreatorReport } from "@/lib/creators/report";
import { confirmVerification, startVerification } from "@/lib/creators/verify";
import { requestWorkerRun } from "@/lib/jobs";
import { addCreator, createWatchlist, listWatchlists } from "@/lib/watchlists";
import { failure, field } from "./action-helpers";
import { RANKINGS_TAG, creatorPageTag } from "./tags";

/**
 * Server actions of the creator pages and the rankings. Each one resolves the signed-in customer
 * itself (signed-out visitors are sent to sign in) and leaves every rule — allowances, ownership,
 * reuse of fresh reports, the bio check — to the creators and watchlists data layers.
 */

const AREA = "creators.pages";
const HANDLE_HINT = "Enter an X handle such as @name, or a link to the account's profile.";

/** Start a report on any public handle, then open the creator's page where it is prepared. */
export async function requestReportAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const raw = field(formData, "handle", 300);
  const handle = parseHandle(raw);
  if (!handle) return { status: "error", fieldErrors: { handle: HANDLE_HINT }, values: { handle: raw } };
  const actor = await requireActor();
  try {
    await requestCreatorReport(actor, { handle, via: "app" });
  } catch (err) {
    return failure(err, AREA, "request a creator report", { handle: raw });
  }
  // The report is prepared in the background: make sure a worker picks it up now.
  after(() => requestWorkerRun());
  redirect(`/creators/${handle}`);
}

/** Ask for a newer report on a handle the customer already has a report on. Stays on the page. */
export async function refreshReportAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const handle = parseHandle(field(formData, "handle", 300));
  if (!handle) return { status: "error", message: HANDLE_HINT };
  const actor = await requireActor();
  try {
    const started = await requestCreatorReport(actor, { handle, via: "app" });
    after(() => requestWorkerRun());
    refresh();
    return {
      status: "success",
      message: started.reused ? `Your report on @${handle} is already up to date.` : `We're preparing a new report on @${handle}.`,
    };
  } catch (err) {
    return failure(err, AREA, "refresh a creator report");
  }
}

/** Put the creator on one of the customer's watchlists (or on a new one). */
export async function watchCreatorAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const handle = parseHandle(field(formData, "handle", 300));
  if (!handle) return { status: "error", message: HANDLE_HINT };
  const chosen = field(formData, "watchlist", 100);
  const newName = field(formData, "name", 200);
  const actor = await requireActor();
  try {
    let listId = chosen;
    let listName: string;
    if (chosen === "" || chosen === "new") {
      const created = await createWatchlist(actor, newName || "Creators I watch");
      listId = created.id;
      listName = created.name;
    } else {
      const lists = await listWatchlists(actor);
      const list = lists.find((l) => l.id === chosen);
      if (!list) return { status: "error", message: "We couldn't find that watchlist. Choose another one." };
      listName = list.name;
    }
    await addCreator(actor, listId, handle, { source: "app" });
    refresh();
    return { status: "success", message: `@${handle} is on your watchlist “${listName}”.`, values: { watchlist: listId } };
  } catch (err) {
    return failure(err, AREA, "watch a creator");
  }
}

/** Step 1 of joining the rankings: the personal code to put in the account's bio. Changes nothing. */
export async function startVerificationAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const raw = field(formData, "handle", 300);
  const handle = parseHandle(raw);
  if (!handle) return { status: "error", fieldErrors: { handle: HANDLE_HINT }, values: { handle: raw } };
  const actor = await requireActor();
  try {
    const start = await startVerification(actor, handle);
    return { status: "success", values: { handle: start.handle, code: start.code, instructions: start.instructions } };
  } catch (err) {
    return failure(err, AREA, "start a bio check", { handle: raw });
  }
}

/** Step 2: look at the bio once; the account is listed only when the code is there. */
export async function confirmVerificationAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const handle = parseHandle(field(formData, "handle", 300));
  if (!handle) return { status: "error", message: HANDLE_HINT };
  const actor = await requireActor();
  try {
    const result = await confirmVerification(actor, handle);
    if (result.listed) {
      updateTag(RANKINGS_TAG);
      updateTag(creatorPageTag(result.handle));
      if (result.reportId) after(() => requestWorkerRun());
      refresh();
    }
    return { status: result.listed ? "success" : "error", message: result.message, values: { handle: result.handle } };
  } catch (err) {
    return failure(err, AREA, "check a bio");
  }
}

/** Take an account the customer listed out of the rankings. */
export async function leaveRankingsAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const handle = parseHandle(field(formData, "handle", 300));
  if (!handle) return { status: "error", message: HANDLE_HINT };
  const actor = await requireActor();
  try {
    const left = await leaveRankings(actor, handle);
    updateTag(RANKINGS_TAG);
    updateTag(creatorPageTag(left.handle));
    refresh();
    return { status: "success", message: `@${left.handle} is no longer in the rankings.` };
  } catch (err) {
    return failure(err, AREA, "leave the rankings");
  }
}
