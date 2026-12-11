"use server";

import { refresh } from "next/cache";
import { redirect } from "next/navigation";
import { failure, field } from "@/components/creators/action-helpers";
import { requireActor } from "@/lib/auth/actor";
import type { FormState } from "@/lib/auth/form-state";
import { WATCHLIST_LIMITS, addCreator, addTopic, createWatchlist, deleteWatchlist, removeItem, renameWatchlist } from "@/lib/watchlists";

/**
 * Server actions of the watchlist pages. Each resolves the signed-in customer itself; the
 * watchlists data layer checks that the list is theirs (anyone else's is "not found"), the limits,
 * and what may be watched.
 */

const AREA = "watchlists.pages";

/** Make a new watchlist and open it. */
export async function createWatchlistAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const name = field(formData, "name", WATCHLIST_LIMITS.nameMax * 4);
  if (name === "") return { status: "error", fieldErrors: { name: "Give the watchlist a name." }, values: { name } };
  const actor = await requireActor();
  let id: string;
  try {
    id = (await createWatchlist(actor, name)).id;
  } catch (err) {
    const failed = await failure(err, AREA, "create a watchlist", { name });
    if (failed.code === "invalid_input" && failed.message) return { ...failed, fieldErrors: { name: failed.message }, message: undefined };
    return failed;
  }
  redirect(`/watchlists/${id}`);
}

/** Rename a watchlist. */
export async function renameWatchlistAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const id = field(formData, "id", 100);
  const name = field(formData, "name", WATCHLIST_LIMITS.nameMax * 4);
  if (name === "") return { status: "error", fieldErrors: { name: "Give the watchlist a name." }, values: { name } };
  const actor = await requireActor();
  try {
    const renamed = await renameWatchlist(actor, id, name);
    refresh();
    return { status: "success", message: `Renamed to “${renamed.name}”.`, values: { name: renamed.name } };
  } catch (err) {
    const failed = await failure(err, AREA, "rename a watchlist", { name });
    if (failed.code === "invalid_input" && failed.message) return { ...failed, fieldErrors: { name: failed.message }, message: undefined };
    return failed;
  }
}

/** Delete a watchlist (its items go with it; the creators and topics themselves are untouched). */
export async function deleteWatchlistAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const id = field(formData, "id", 100);
  const actor = await requireActor();
  try {
    await deleteWatchlist(actor, id);
  } catch (err) {
    return failure(err, AREA, "delete a watchlist");
  }
  redirect("/watchlists");
}

/** Add a creator by handle or profile link. */
export async function addCreatorAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const id = field(formData, "id", 100);
  const handle = field(formData, "handle", 300);
  if (handle === "") return { status: "error", fieldErrors: { handle: "Enter an X handle like @name, or a link to a profile on X." }, values: { handle } };
  const actor = await requireActor();
  try {
    const item = await addCreator(actor, id, handle, { source: "app" });
    refresh();
    const name = item.kind === "creator" && item.creator.state === "available" ? `@${item.creator.handle}` : "The account";
    return { status: "success", message: `${name} is on this watchlist.` };
  } catch (err) {
    const failed = await failure(err, AREA, "add a creator to a watchlist", { handle });
    if (failed.code === "invalid_input" && failed.message) return { ...failed, fieldErrors: { handle: failed.message }, message: undefined };
    return failed;
  }
}

/** Add a topic. */
export async function addTopicAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const id = field(formData, "id", 100);
  const topicId = field(formData, "topic", 100);
  if (topicId === "") return { status: "error", fieldErrors: { topic: "Choose a topic to watch." } };
  const actor = await requireActor();
  try {
    const item = await addTopic(actor, id, topicId);
    refresh();
    const name = item.kind === "topic" && item.topic.state === "available" ? `“${item.topic.name}”` : "The topic";
    return { status: "success", message: `${name} is on this watchlist.` };
  } catch (err) {
    return failure(err, AREA, "add a topic to a watchlist");
  }
}

/** Take a creator or topic off the list. */
export async function removeWatchItemAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const id = field(formData, "id", 100);
  const itemId = field(formData, "item", 100);
  const actor = await requireActor();
  try {
    await removeItem(actor, id, itemId);
    refresh();
    return { status: "success", message: "Removed from this watchlist." };
  } catch (err) {
    return failure(err, AREA, "remove an item from a watchlist");
  }
}
