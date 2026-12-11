"use server";

import { refresh } from "next/cache";
import { getActor, requireActor } from "@/lib/auth/actor";
import type { FormState } from "@/lib/auth/form-state";
import { failure, field } from "@/components/creators/action-helpers";
import { savePost, unsave, unsaveByTarget, updateSavedItem } from "@/lib/saved";
import { isResearchError } from "@/lib/research/errors";
import { describeError } from "@/lib/errors";
import { logEvent } from "@/lib/events";

/**
 * Server actions of the Saved library. Each resolves the signed-in customer itself; the saved data
 * layer checks ownership (someone else's item is "not found"), limits and what can be saved.
 */

const AREA = "saved.pages";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SIGNED_OUT = "Your session has ended. Sign in again to save posts.";

/** What a one-click save or unsave returns to its button. */
export type ToggleResult = { ok: boolean; saved: boolean; message: string };

/** Tags typed as "launch, hooks, ideas": split on commas; the data layer cleans and checks each. */
function tagsFrom(raw: string): string[] {
  return raw
    .split(",")
    .map((t) => t.trim())
    .filter((t) => t !== "");
}

async function toggleFailure(err: unknown, what: string, saved: boolean): Promise<ToggleResult> {
  if (isResearchError(err)) return { ok: false, saved, message: err.message };
  await logEvent("error", AREA, `A customer action failed: ${what}`, { error: describeError(err) }, "page_action_failed");
  return { ok: false, saved, message: "That didn't work just now. Please try again in a minute." };
}

/** Save a post from the library (one click on a post shown as evidence). */
export async function savePostAction(postId: string): Promise<ToggleResult> {
  if (typeof postId !== "string" || !UUID.test(postId)) return { ok: false, saved: false, message: "We couldn't find that post." };
  const actor = await getActor();
  if (!actor) return { ok: false, saved: false, message: SIGNED_OUT };
  try {
    await savePost(actor, { postId, source: "app" });
    return { ok: true, saved: true, message: "Saved." };
  } catch (err) {
    return toggleFailure(err, "save a post", false);
  }
}

/** Take a post out of the Saved library again (by the post, from wherever it is shown). */
export async function unsavePostAction(postId: string): Promise<ToggleResult> {
  if (typeof postId !== "string" || !UUID.test(postId)) return { ok: false, saved: true, message: "We couldn't find that post." };
  const actor = await getActor();
  if (!actor) return { ok: false, saved: true, message: SIGNED_OUT };
  try {
    await unsaveByTarget(actor, { kind: "post", id: postId });
    return { ok: true, saved: false, message: "Removed from Saved." };
  } catch (err) {
    return toggleFailure(err, "unsave a post", true);
  }
}

/** Save any X post by its link, with an optional note and tags. */
export async function saveByLinkAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const url = field(formData, "url", 500);
  const note = field(formData, "note", 2000);
  const tags = field(formData, "tags", 1000);
  const values = { url, note, tags };
  if (url === "") return { status: "error", fieldErrors: { url: "Paste a link to a post on X." }, values };
  const actor = await requireActor();
  try {
    await savePost(actor, { url, note: note === "" ? undefined : note, tags: tags === "" ? undefined : tagsFrom(tags), source: "app" });
  } catch (err) {
    const failed = await failure(err, AREA, "save a post by link", values);
    if (failed.code === "invalid_input" && failed.message) return { ...failed, fieldErrors: { url: failed.message }, message: undefined };
    return failed;
  }
  refresh();
  return { status: "success", message: "Saved. It's at the top of your library." };
}

/** Change the note and tags of one saved item. */
export async function updateSavedItemAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const id = field(formData, "id", 100);
  const note = field(formData, "note", 2000);
  const tags = field(formData, "tags", 1000);
  const values = { note, tags };
  if (!UUID.test(id)) return { status: "error", message: "We couldn't find that item in your saved library.", values };
  const actor = await requireActor();
  try {
    await updateSavedItem(actor, id, { note: note === "" ? null : note, tags: tagsFrom(tags) });
  } catch (err) {
    return failure(err, AREA, "update a saved item", values);
  }
  refresh();
  return { status: "success", message: "Note and tags saved.", values };
}

/** Remove one item from the Saved library. */
export async function removeSavedItemAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const id = field(formData, "id", 100);
  if (!UUID.test(id)) return { status: "error", message: "We couldn't find that item in your saved library." };
  const actor = await requireActor();
  try {
    await unsave(actor, id);
  } catch (err) {
    return failure(err, AREA, "remove a saved item");
  }
  refresh();
  return { status: "success", message: "Removed from Saved." };
}
