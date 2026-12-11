import "server-only";
import { isValidPostId, canonicalPostUrl } from "@/lib/intel/snowflake";
import { ResearchError } from "@/lib/research/errors";
import { decodeSavedCursor, listSaved, saveDraft, saveFinding, savePost, saveResearch, unsave, type SaveSource, type SavedItemView } from "@/lib/saved";
import { endpoint, type ClientKind } from "../http";
import { toApiSavedItem } from "../mappers";
import { OPS } from "../spec";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function sourceOf(client: ClientKind): SaveSource {
  return client === "extension" ? "extension" : "api";
}

/** GET /saved — the account's saved items, most recently saved first. */
export const listSavedItems = endpoint(OPS.listSaved, async ({ actor, query, now }) => {
  if (query.cursor !== undefined && decodeSavedCursor(query.cursor) === null) {
    throw new ResearchError("invalid_input", "That page link is no longer valid. Start again from the first page.");
  }
  const page = await listSaved(actor, { kind: query.kind, tag: query.tag, q: query.q, limit: query.limit, cursor: query.cursor ?? null }, { now });
  return { status: 200, body: { data: page.items.map(toApiSavedItem), next_cursor: page.nextCursor } };
});

/**
 * POST /saved — exactly one of post_url, post_id, finding_id, session_id or draft_id. A post we have
 * not measured yet is read at once (confirmed email, 40 a day, refused while customer research is
 * paused); saving the same thing again returns the same item.
 */
export const saveItem = endpoint(OPS.saveItem, async ({ actor, body, client, now, wake }) => {
  const source = sourceOf(client);
  // A note sent as null clears it (the saved library reads an empty note as none).
  const note = body.note === null ? "" : body.note;
  const opts = { note, tags: body.tags, source, now };
  let item: SavedItemView;
  if (body.post_url !== undefined) {
    item = await savePost(actor, { url: body.post_url, note, tags: body.tags, source }, { now });
    wake();
  } else if (body.post_id !== undefined) {
    const id = body.post_id.trim();
    if (UUID.test(id)) {
      item = await savePost(actor, { postId: id.toLowerCase(), note, tags: body.tags, source }, { now });
    } else if (isValidPostId(id)) {
      item = await savePost(actor, { url: canonicalPostUrl(null, id), note, tags: body.tags, source }, { now });
      wake();
    } else {
      throw new ResearchError("not_found", "We couldn't find that post.");
    }
  } else if (body.finding_id !== undefined) {
    item = await saveFinding(actor, body.finding_id.trim(), opts);
  } else if (body.session_id !== undefined) {
    item = await saveResearch(actor, body.session_id.trim(), opts);
  } else if (body.draft_id !== undefined) {
    item = await saveDraft(actor, body.draft_id.trim(), opts);
  } else {
    // The body schema allows exactly one target, so this is never reached.
    throw new ResearchError("invalid_input", "Give exactly one of post_url, post_id, finding_id, session_id or draft_id.");
  }
  return { status: 200, body: toApiSavedItem(item) };
});

/** DELETE /saved/{id} — remove a saved item. */
export const deleteSavedItem = endpoint(OPS.deleteSaved, async ({ actor, params }) => {
  const id = (params.id ?? "").trim().toLowerCase();
  await unsave(actor, id);
  return { status: 200, body: { id, deleted: true as const } };
});
