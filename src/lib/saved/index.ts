import "server-only";
import type { Actor } from "@/lib/auth/actor";
import { isUuid, mapChunks, uniqueIds } from "@/lib/corpus";
import { describeError } from "@/lib/errors";
import { logEvent } from "@/lib/events";
import { rowToFinding } from "@/lib/feed/store";
import { FindingKindSchema } from "@/lib/feed/types";
import { isPlausiblePostId } from "@/lib/intel/snowflake";
import { ResearchError } from "@/lib/research/errors";
import { DraftKindSchema, DraftPlatformSchema, RunPhaseSchema, RunStatusSchema } from "@/lib/research/types";
import { getPolicy } from "@/lib/settings/store";
import type { Tables } from "@/lib/supabase/database.types";
import { svc, unwrap, unwrapOne, unwrapRows } from "@/lib/supabase/service";
import type { CallContext } from "@/lib/xai";
import { ensureAssessed, libraryPost, lookupPost, postSearchTexts, readUnknownPost, resolveSavedPosts } from "./posts";
import {
  INVALID_POST_LINK,
  SAVED_LIMITS,
  SAVED_MESSAGES,
  clampPageSize,
  cleanTag,
  decodeSavedCursor,
  encodeSavedCursor,
  isSaveSource,
  isSavedKind,
  matchesTokens,
  normalizeNote,
  normalizeTags,
  parseSavedPostUrl,
  searchTokens,
  type SaveSource,
  type SavedCursor,
  type SavedDraftView,
  type SavedFilter,
  type SavedFindingView,
  type SavedItemView,
  type SavedKind,
  type SavedPage,
  type SavedPostView,
  type SavedResearchView,
  type SavedState,
  type SavedTag,
} from "./types";

export * from "./types";
export { originForSource, providerConfigured, saveReadBucket } from "./posts";

/**
 * The customer's Saved library: posts, findings, research and drafts in one list, with private
 * notes and tags.
 *
 * Every function takes the Actor first. Reads of saved items, research and drafts go through
 * `actor.db` filtered by `actor.userId`; writes go through the service client only after an
 * ownership check in the same function. Somebody else's saved item, research or draft behaves
 * exactly like one that does not exist ("not_found"). Shared content (posts, findings) is read
 * through the library and feed modules, which return only what may be shown.
 */

const ITEM_COLUMNS = "id, user_id, kind, post_id, finding_id, session_id, draft_id, note, tags, source, created_at" as const;
type ItemRow = Pick<Tables<"saved_items">, "id" | "user_id" | "kind" | "post_id" | "finding_id" | "session_id" | "draft_id" | "note" | "tags" | "source" | "created_at">;

const TARGET_COLUMN = { post: "post_id", finding: "finding_id", research: "session_id", draft: "draft_id" } as const satisfies Record<SavedKind, string>;

const IN_CHUNK = 100;
/** Rows per read when a list must be read in full (the database hands out at most 1000 per request). */
const READ_PAGE = 1000;
/** Saved items read per step while searching. */
const SCAN_BATCH = 200;
/** A search looks through at most this many saved items (more than the per-customer limit). */
const MAX_SCAN = 3000;
/** Research sessions per request when looking up their latest investigation. */
const RUN_CHUNK = 25;

export type SaveOptions = {
  note?: string | null;
  tags?: string[];
  source?: SaveSource;
  now?: Date;
};

export type SavePostInput = {
  /** A post in the library (its library id). */
  postId?: string;
  /** A link to a post on X. */
  url?: string;
  note?: string;
  tags?: string[];
  source: SaveSource;
};

type Patch = { note: string | null | undefined; tags: string[] | undefined };

/* ------------------------------------------------------------------------------------------------
 * Small helpers
 * ---------------------------------------------------------------------------------------------- */

function notFound(message: string = SAVED_MESSAGES.notFound): ResearchError {
  return new ResearchError("not_found", message);
}

function invalid(message: string): ResearchError {
  return new ResearchError("invalid_input", message);
}

/** Note and tags as given: undefined means "leave as it is". */
function readPatch(input: { note?: string | null; tags?: string[] }): Patch {
  return {
    note: input.note === undefined ? undefined : normalizeNote(input.note),
    tags: input.tags === undefined ? undefined : normalizeTags(input.tags),
  };
}

function readSource(value: unknown): SaveSource {
  if (value === undefined) return "app";
  if (!isSaveSource(value)) throw invalid("Unknown source for this save.");
  return value;
}

async function loadOwnItem(actor: Actor, id: string): Promise<ItemRow | null> {
  if (!isUuid(id)) return null;
  const rows = unwrapRows(await actor.db.from("saved_items").select(ITEM_COLUMNS).eq("id", id.toLowerCase()).eq("user_id", actor.userId).limit(1), "load saved item");
  return rows[0] ?? null;
}

async function findByTarget(actor: Actor, kind: SavedKind, targetId: string): Promise<ItemRow | null> {
  const rows = unwrapRows(
    await actor.db.from("saved_items").select(ITEM_COLUMNS).eq("user_id", actor.userId).eq("kind", kind).eq(TARGET_COLUMN[kind], targetId).limit(1),
    "load saved item",
  );
  return rows[0] ?? null;
}

/** How many items the customer has saved. */
export async function countSaved(actor: Actor): Promise<number> {
  const result = await actor.db.from("saved_items").select("id", { count: "exact", head: true }).eq("user_id", actor.userId);
  unwrap(result, "count saved items");
  return result.count ?? 0;
}

async function ensureRoom(actor: Actor): Promise<void> {
  if ((await countSaved(actor)) >= SAVED_LIMITS.maxItems) throw new ResearchError("allowance_reached", SAVED_MESSAGES.limitReached);
}

async function applyPatch(actor: Actor, row: ItemRow, patch: Patch): Promise<ItemRow> {
  const change: { note?: string | null; tags?: string[] } = {};
  if (patch.note !== undefined) change.note = patch.note;
  if (patch.tags !== undefined) change.tags = patch.tags;
  if (Object.keys(change).length === 0) return row;
  const rows = unwrapRows(await svc().from("saved_items").update(change).eq("id", row.id).eq("user_id", actor.userId).select(ITEM_COLUMNS), "update saved item");
  if (!rows[0]) throw notFound();
  return rows[0];
}

/**
 * Save a target, or return the existing saved item for it (updating note and tags only when given).
 * The ownership or existence of the target has been checked by the caller.
 */
async function storeItem(actor: Actor, kind: SavedKind, targetId: string, patch: Patch, source: SaveSource): Promise<{ row: ItemRow; created: boolean }> {
  const existing = await findByTarget(actor, kind, targetId);
  if (existing) return { row: await applyPatch(actor, existing, patch), created: false };
  await ensureRoom(actor);
  const inserted = await svc()
    .from("saved_items")
    .insert({
      user_id: actor.userId,
      kind,
      post_id: kind === "post" ? targetId : null,
      finding_id: kind === "finding" ? targetId : null,
      session_id: kind === "research" ? targetId : null,
      draft_id: kind === "draft" ? targetId : null,
      note: patch.note ?? null,
      tags: patch.tags ?? [],
      source,
    })
    .select(ITEM_COLUMNS)
    .single();
  if (inserted.error?.code === "23505") {
    // Saved a moment ago by another request: that item is the one.
    const again = await findByTarget(actor, kind, targetId);
    if (again) return { row: await applyPatch(actor, again, patch), created: false };
  }
  return { row: unwrapOne(inserted, "save item"), created: true };
}

async function removeRow(actor: Actor, row: ItemRow): Promise<void> {
  unwrap(await svc().from("saved_items").delete().eq("id", row.id).eq("user_id", actor.userId).select("id"), "remove saved item");
  if (row.kind !== "research" || !row.session_id) return;
  try {
    unwrap(await svc().from("research_sessions").update({ is_saved: false }).eq("id", row.session_id).eq("user_id", actor.userId).select("id"), "mark research not saved");
  } catch (err) {
    // Keep the two in step: put the saved item back exactly as it was.
    const restored = await svc().from("saved_items").insert(row).select("id");
    if (restored.error) {
      await logEvent("error", "saved", "A saved research item could not be restored after a failed update", { error: describeError(err), restoreError: restored.error.message }, "saved_restore_failed");
    }
    throw err;
  }
}

/* ------------------------------------------------------------------------------------------------
 * Saving
 * ---------------------------------------------------------------------------------------------- */

/**
 * Save a post: a post in the library (by its library id) or any X post by its link.
 *
 * A post the library already holds is saved at once (twice → the same item; note and tags change
 * only when given). A post it has never seen is read by the server — never from numbers or text
 * the caller sends — which needs a confirmed email, room in the Saved library and one of the
 * customer's 40 daily reads. When the post cannot be read, nothing is saved and "unavailable" is
 * thrown with a sentence the customer can act on.
 */
export async function savePost(actor: Actor, input: SavePostInput, opts: { now?: Date; call?: Partial<CallContext> } = {}): Promise<SavedItemView> {
  const now = opts.now ?? new Date();
  const source = readSource(input.source);
  const patch = readPatch(input);
  const byId = typeof input.postId === "string" && input.postId.trim() !== "";
  const byUrl = typeof input.url === "string" && input.url.trim() !== "";
  if (byId === byUrl) throw invalid("Give either a post from your library or a link to a post on X — one of the two.");

  let postId: string;
  if (byId) {
    const id = (input.postId as string).trim().toLowerCase();
    const post = isUuid(id) ? await libraryPost(id) : null;
    if (!post) throw notFound("We couldn't find that post.");
    await ensureAssessed(post, await getPolicy(), now);
    postId = post.id;
  } else {
    const parsed = parseSavedPostUrl(input.url);
    if (!parsed) throw invalid(INVALID_POST_LINK);
    if (!isPlausiblePostId(parsed.id, now)) throw invalid("That link doesn't point to a post that exists on X. Check it and try again.");
    const found = await lookupPost(parsed.id, parsed.handle);
    if (found.found === "blocked") throw new ResearchError("unavailable", SAVED_MESSAGES.blockedPost);
    if (found.found === "library") {
      await ensureAssessed(found.post, await getPolicy(), now);
      postId = found.post.id;
    } else {
      if (!actor.emailVerified) throw new ResearchError("not_verified", "Confirm your email address to save posts we haven't measured yet.");
      // Checked before the paid read: a read that could not be saved would be money spent for nothing.
      await ensureRoom(actor);
      postId = await readUnknownPost(actor, parsed.id, { source, policy: await getPolicy(), now, call: opts.call });
    }
  }

  const { row } = await storeItem(actor, "post", postId, patch, source);
  return (await resolveItems(actor, [row], now))[0];
}

/** Save a finding (any finding that has not been withdrawn). */
export async function saveFinding(actor: Actor, findingId: string, opts: SaveOptions = {}): Promise<SavedItemView> {
  const now = opts.now ?? new Date();
  const source = readSource(opts.source);
  const patch = readPatch(opts);
  const message = "We couldn't find that finding.";
  if (!isUuid(findingId)) throw notFound(message);
  const id = findingId.toLowerCase();
  const rows = unwrapRows(await svc().from("findings").select("id").eq("id", id).neq("status", "hidden").limit(1), "load finding");
  if (rows.length === 0) throw notFound(message);
  const { row } = await storeItem(actor, "finding", id, patch, source);
  return (await resolveItems(actor, [row], now))[0];
}

/**
 * Save one of the customer's own research conversations. Also marks the conversation as saved;
 * the saved item and the mark are kept in step (if one write fails, the other is undone).
 */
export async function saveResearch(actor: Actor, sessionId: string, opts: SaveOptions = {}): Promise<SavedItemView> {
  const now = opts.now ?? new Date();
  const source = readSource(opts.source);
  const patch = readPatch(opts);
  const message = "We couldn't find that research.";
  if (!isUuid(sessionId)) throw notFound(message);
  const id = sessionId.toLowerCase();
  const sessions = unwrapRows(await actor.db.from("research_sessions").select("id, is_saved").eq("id", id).eq("user_id", actor.userId).limit(1), "load research");
  const session = sessions[0];
  if (!session) throw notFound(message);

  const { row, created } = await storeItem(actor, "research", id, patch, source);
  if (!session.is_saved) {
    try {
      unwrap(await svc().from("research_sessions").update({ is_saved: true }).eq("id", id).eq("user_id", actor.userId).select("id"), "mark research saved");
    } catch (err) {
      if (created) {
        const undo = await svc().from("saved_items").delete().eq("id", row.id).eq("user_id", actor.userId);
        if (undo.error) {
          await logEvent("error", "saved", "A saved research item could not be removed after a failed update", { error: describeError(err), undoError: undo.error.message }, "saved_undo_failed");
        }
      }
      throw err;
    }
  }
  return (await resolveItems(actor, [row], now))[0];
}

/** Save one of the customer's own drafts. */
export async function saveDraft(actor: Actor, draftId: string, opts: SaveOptions = {}): Promise<SavedItemView> {
  const now = opts.now ?? new Date();
  const source = readSource(opts.source);
  const patch = readPatch(opts);
  const message = "We couldn't find that draft.";
  if (!isUuid(draftId)) throw notFound(message);
  const id = draftId.toLowerCase();
  const drafts = unwrapRows(await actor.db.from("content_drafts").select("id").eq("id", id).eq("user_id", actor.userId).limit(1), "load draft");
  if (drafts.length === 0) throw notFound(message);
  const { row } = await storeItem(actor, "draft", id, patch, source);
  return (await resolveItems(actor, [row], now))[0];
}

/* ------------------------------------------------------------------------------------------------
 * Removing and editing
 * ---------------------------------------------------------------------------------------------- */

/** Remove a saved item. Unknown, or somebody else's → "not_found". Unsaving research also clears its saved mark. */
export async function unsave(actor: Actor, savedItemId: string): Promise<void> {
  const row = await loadOwnItem(actor, savedItemId);
  if (!row) throw notFound();
  await removeRow(actor, row);
}

/**
 * Remove the saved item for a target (the "Saved" toggle on a post, finding, research or draft).
 * Returns false when it was not saved. For research, a saved mark left without an item is cleared too.
 */
export async function unsaveByTarget(actor: Actor, target: { kind: SavedKind; id: string }): Promise<boolean> {
  if (!isSavedKind(target.kind)) throw invalid("Choose a post, finding, research or draft.");
  if (!isUuid(target.id)) return false;
  const id = target.id.toLowerCase();
  const row = await findByTarget(actor, target.kind, id);
  if (row) {
    await removeRow(actor, row);
    return true;
  }
  if (target.kind !== "research") return false;
  const sessions = unwrapRows(await actor.db.from("research_sessions").select("id, is_saved").eq("id", id).eq("user_id", actor.userId).limit(1), "load research");
  if (!sessions[0]?.is_saved) return false;
  unwrap(await svc().from("research_sessions").update({ is_saved: false }).eq("id", id).eq("user_id", actor.userId).select("id"), "mark research not saved");
  return true;
}

/** Change a saved item's note (null clears it; at most 500 characters) and/or tags (at most 8). */
export async function updateSavedItem(actor: Actor, id: string, patch: { note?: string | null; tags?: string[] }, opts: { now?: Date } = {}): Promise<SavedItemView> {
  const now = opts.now ?? new Date();
  const change = readPatch(patch);
  const row = await loadOwnItem(actor, id);
  if (!row) throw notFound();
  const updated = await applyPatch(actor, row, change);
  return (await resolveItems(actor, [updated], now))[0];
}

/* ------------------------------------------------------------------------------------------------
 * Reading
 * ---------------------------------------------------------------------------------------------- */

/** One saved item as it can be shown now, or null (unknown, or somebody else's). */
export async function getSavedItem(actor: Actor, id: string, opts: { now?: Date } = {}): Promise<SavedItemView | null> {
  const row = await loadOwnItem(actor, id);
  if (!row) return null;
  return (await resolveItems(actor, [row], opts.now ?? new Date()))[0];
}

type Scope = { kind: SavedKind | null; tag: string | null; after: SavedCursor | null };

async function readRows(actor: Actor, scope: Scope, count: number): Promise<ItemRow[]> {
  let query = actor.db.from("saved_items").select(ITEM_COLUMNS).eq("user_id", actor.userId);
  if (scope.kind) query = query.eq("kind", scope.kind);
  // Tags hold only letters, digits, spaces and dashes (normalizeTags), so quoting is enough.
  if (scope.tag) query = query.filter("tags", "cs", `{"${scope.tag}"}`);
  if (scope.after) {
    // Both values were checked when the cursor was read (a timestamp and a uuid); quoted for the filter syntax.
    const { at, id } = scope.after;
    query = query.or(`created_at.lt."${at}",and(created_at.eq."${at}",id.lt.${id})`);
  }
  return unwrapRows(await query.order("created_at", { ascending: false }).order("id", { ascending: false }).limit(count), "list saved items");
}

function cursorOf(row: ItemRow): SavedCursor {
  return { at: row.created_at, id: row.id };
}

/** The texts a search can match on, per saved item, for items whose note and tags alone do not match. */
async function targetTexts(actor: Actor, rows: readonly ItemRow[]): Promise<Map<string, string[]>> {
  const ids = (kind: SavedKind, pick: (r: ItemRow) => string | null) =>
    uniqueIds(rows.filter((r) => r.kind === kind).map(pick).filter((v): v is string => typeof v === "string"));
  const postIds = ids("post", (r) => r.post_id);
  const findingIds = ids("finding", (r) => r.finding_id);
  const sessionIds = ids("research", (r) => r.session_id);
  const draftIds = ids("draft", (r) => r.draft_id);

  const [posts, findings, sessions, drafts] = await Promise.all([
    postSearchTexts(postIds),
    mapChunks(findingIds, IN_CHUNK, async (part) => unwrapRows(await svc().from("findings").select("id, title").in("id", part).neq("status", "hidden"), "load saved finding titles")),
    mapChunks(sessionIds, IN_CHUNK, async (part) =>
      unwrapRows(await actor.db.from("research_sessions").select("id, title").eq("user_id", actor.userId).in("id", part), "load saved research titles"),
    ),
    mapChunks(draftIds, IN_CHUNK, async (part) =>
      unwrapRows(await actor.db.from("content_drafts").select("id, title, kind").eq("user_id", actor.userId).in("id", part), "load saved draft titles"),
    ),
  ]);
  const out = new Map<string, string[]>();
  for (const [id, texts] of posts) out.set(`post:${id}`, texts);
  for (const f of findings) out.set(`finding:${f.id}`, [f.title]);
  for (const s of sessions) out.set(`research:${s.id}`, [s.title]);
  for (const d of drafts) out.set(`draft:${d.id}`, [d.title, d.kind.replace(/_/g, " ")]);
  return out;
}

function targetKey(row: ItemRow): string | null {
  const id = row.post_id ?? row.finding_id ?? row.session_id ?? row.draft_id;
  return id ? `${row.kind}:${id}` : null;
}

async function matchRows(actor: Actor, rows: readonly ItemRow[], tokens: readonly string[]): Promise<ItemRow[]> {
  const own = (r: ItemRow) => [r.note, ...(r.tags ?? [])];
  const pending = rows.filter((r) => !matchesTokens(own(r), tokens));
  const texts = pending.length > 0 ? await targetTexts(actor, pending) : new Map<string, string[]>();
  return rows.filter((r) => {
    if (matchesTokens(own(r), tokens)) return true;
    const key = targetKey(r);
    return matchesTokens([...own(r), ...(key ? (texts.get(key) ?? []) : [])], tokens);
  });
}

/** Rows that match a search, in list order, starting after the cursor; at most `count`. */
async function searchRows(actor: Actor, scope: Scope, tokens: readonly string[], count: number): Promise<ItemRow[]> {
  const out: ItemRow[] = [];
  let after = scope.after;
  let scanned = 0;
  while (out.length < count && scanned < MAX_SCAN) {
    const batch = await readRows(actor, { ...scope, after }, SCAN_BATCH);
    if (batch.length === 0) break;
    scanned += batch.length;
    out.push(...(await matchRows(actor, batch, tokens)));
    if (batch.length < SCAN_BATCH) break;
    after = cursorOf(batch[batch.length - 1]);
  }
  return out.slice(0, count);
}

/**
 * The customer's saved items, newest first, a page at a time (keyset pagination: no duplicates or
 * gaps when items are added or removed between pages). Filters: kind, tag, and a search over notes,
 * tags, titles and — for posts — the post's text and its author's handle or name.
 * Every item is resolved for display in batches (a fixed number of reads per page).
 */
export async function listSaved(actor: Actor, filter: SavedFilter = {}, opts: { now?: Date } = {}): Promise<SavedPage> {
  const now = opts.now ?? new Date();
  const limit = clampPageSize(filter.limit);
  if (filter.kind !== undefined && filter.kind !== null && !isSavedKind(filter.kind)) throw invalid("Choose posts, findings, research or drafts.");
  let tag: string | null = null;
  if (typeof filter.tag === "string" && filter.tag.trim() !== "") {
    const cleaned = cleanTag(filter.tag);
    // A tag that cannot exist matches nothing.
    if (cleaned.tag === null) return { items: [], nextCursor: null };
    tag = cleaned.tag;
  }
  const scope: Scope = { kind: filter.kind ?? null, tag, after: decodeSavedCursor(filter.cursor) };
  const tokens = searchTokens(filter.q);
  const rows = tokens.length === 0 ? await readRows(actor, scope, limit + 1) : await searchRows(actor, scope, tokens, limit + 1);
  const page = rows.slice(0, limit);
  const nextCursor = rows.length > limit && page.length > 0 ? encodeSavedCursor(cursorOf(page[page.length - 1])) : null;
  return { items: await resolveItems(actor, page, now), nextCursor };
}

/** Which of these posts, findings, research conversations and drafts the customer has saved (one read per kind). */
export async function savedState(actor: Actor, refs: { postIds?: string[]; findingIds?: string[]; sessionIds?: string[]; draftIds?: string[] }): Promise<SavedState> {
  const state: SavedState = { posts: {}, findings: {}, research: {}, drafts: {} };
  const lookups: { kind: SavedKind; ids: string[]; into: Record<string, string> }[] = [
    { kind: "post", ids: uniqueIds(refs.postIds ?? []), into: state.posts },
    { kind: "finding", ids: uniqueIds(refs.findingIds ?? []), into: state.findings },
    { kind: "research", ids: uniqueIds(refs.sessionIds ?? []), into: state.research },
    { kind: "draft", ids: uniqueIds(refs.draftIds ?? []), into: state.drafts },
  ];
  await Promise.all(
    lookups.map(async ({ kind, ids, into }) => {
      if (ids.length === 0) return;
      const column = TARGET_COLUMN[kind];
      const rows = await mapChunks(ids, IN_CHUNK, async (part) =>
        unwrapRows(
          await actor.db.from("saved_items").select("id, post_id, finding_id, session_id, draft_id").eq("user_id", actor.userId).eq("kind", kind).in(column, part),
          "load saved state",
        ),
      );
      for (const row of rows) {
        const target = row[column];
        if (target) into[target] = row.id;
      }
    }),
  );
  return state;
}

/** The customer's tags with how many saved items carry each, most used first. */
export async function listTags(actor: Actor): Promise<SavedTag[]> {
  const counts = new Map<string, number>();
  for (let from = 0; from < MAX_SCAN; from += READ_PAGE) {
    const rows = unwrapRows(
      await actor.db.from("saved_items").select("id, tags").eq("user_id", actor.userId).order("id", { ascending: true }).range(from, from + READ_PAGE - 1),
      "list saved tags",
    );
    for (const row of rows) for (const tag of row.tags ?? []) counts.set(tag, (counts.get(tag) ?? 0) + 1);
    if (rows.length < READ_PAGE) break;
  }
  return [...counts.entries()].map(([tag, count]) => ({ tag, count })).sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}

/* ------------------------------------------------------------------------------------------------
 * Resolution for display (batched: a fixed number of reads, whatever the page size)
 * ---------------------------------------------------------------------------------------------- */

async function resolveFindings(ids: readonly string[], now: Date): Promise<Map<string, SavedFindingView>> {
  const out = new Map<string, SavedFindingView>();
  if (ids.length === 0) return out;
  const rows = await mapChunks(ids, IN_CHUNK, async (part) =>
    unwrapRows(await svc().from("findings").select("*, topics(id, slug, name, status, is_public)").in("id", part), "load saved findings"),
  );
  for (const raw of rows) {
    const { topics, ...row } = raw;
    if (row.status === "hidden") continue; // withdrawn: shown as unavailable below
    const validUntil = row.valid_until ? Date.parse(row.valid_until) : null;
    const current = row.status === "active" && (validUntil === null || !Number.isFinite(validUntil) || validUntil > now.getTime());
    if (current) {
      const finding = rowToFinding(row, topics);
      if (finding) out.set(row.id, { state: "current", findingId: row.id, finding: { ...finding, saved: true } });
      continue;
    }
    const kind = FindingKindSchema.safeParse(row.kind);
    out.set(row.id, {
      state: "no_longer_current",
      findingId: row.id,
      title: row.title,
      kind: kind.success ? kind.data : null,
      topic: topics ? { id: topics.id, slug: topics.slug, name: topics.name } : null,
      message: SAVED_MESSAGES.findingNoLongerCurrent,
    });
  }
  return out;
}

async function resolveResearch(actor: Actor, ids: readonly string[]): Promise<Map<string, SavedResearchView>> {
  const out = new Map<string, SavedResearchView>();
  if (ids.length === 0) return out;
  const [sessions, runs] = await Promise.all([
    mapChunks(ids, IN_CHUNK, async (part) =>
      unwrapRows(await actor.db.from("research_sessions").select("id, title, status, last_message_at").eq("user_id", actor.userId).in("id", part), "load saved research"),
    ),
    mapChunks(ids, RUN_CHUNK, async (part) =>
      unwrapRows(
        await actor.db
          .from("research_runs")
          .select("id, session_id, status, phase, created_at")
          .eq("user_id", actor.userId)
          .in("session_id", part)
          .order("created_at", { ascending: false })
          .order("id", { ascending: false })
          .limit(1000),
        "load saved research runs",
      ),
    ),
  ]);
  const latest = new Map<string, { id: string; status: string; phase: string; at: number }>();
  for (const run of runs) {
    if (!run.session_id) continue;
    const at = Date.parse(run.created_at);
    const seen = latest.get(run.session_id);
    if (!seen || at > seen.at) latest.set(run.session_id, { id: run.id, status: run.status, phase: run.phase, at });
  }
  for (const s of sessions) {
    const run = latest.get(s.id);
    const status = run ? RunStatusSchema.safeParse(run.status) : null;
    const phase = run ? RunPhaseSchema.safeParse(run.phase) : null;
    out.set(s.id, {
      state: "available",
      sessionId: s.id,
      title: s.title,
      status: s.status === "archived" ? "archived" : "active",
      lastRun: run && status?.success && phase?.success ? { id: run.id, status: status.data, phase: phase.data } : null,
      lastMessageAt: new Date(s.last_message_at).toISOString(),
    });
  }
  return out;
}

async function resolveDrafts(actor: Actor, ids: readonly string[]): Promise<Map<string, SavedDraftView>> {
  const out = new Map<string, SavedDraftView>();
  if (ids.length === 0) return out;
  const rows = await mapChunks(ids, IN_CHUNK, async (part) =>
    unwrapRows(
      await actor.db.from("content_drafts").select("id, session_id, title, kind, platform, status, created_at").eq("user_id", actor.userId).in("id", part),
      "load saved drafts",
    ),
  );
  for (const d of rows) {
    const kind = DraftKindSchema.safeParse(d.kind);
    if (!kind.success) continue; // unreadable: shown as unavailable
    const platform = d.platform === null ? null : DraftPlatformSchema.safeParse(d.platform);
    out.set(d.id, {
      state: "available",
      draftId: d.id,
      sessionId: d.session_id,
      title: d.title,
      kind: kind.data,
      platform: platform && platform.success ? platform.data : null,
      status: d.status === "pending" || d.status === "failed" ? d.status : "ready",
      createdAt: new Date(d.created_at).toISOString(),
    });
  }
  return out;
}

async function resolveItems(actor: Actor, rows: readonly ItemRow[], now: Date): Promise<SavedItemView[]> {
  const pick = (kind: SavedKind, get: (r: ItemRow) => string | null) =>
    uniqueIds(rows.filter((r) => r.kind === kind).map(get).filter((v): v is string => typeof v === "string"));
  const [posts, findings, research, drafts] = await Promise.all([
    resolveSavedPosts(pick("post", (r) => r.post_id)),
    resolveFindings(pick("finding", (r) => r.finding_id), now),
    resolveResearch(actor, pick("research", (r) => r.session_id)),
    resolveDrafts(actor, pick("draft", (r) => r.draft_id)),
  ]);

  const out: SavedItemView[] = [];
  for (const row of rows) {
    const base = {
      id: row.id,
      note: row.note,
      tags: row.tags ?? [],
      source: isSaveSource(row.source) ? row.source : ("app" as const),
      savedAt: new Date(row.created_at).toISOString(),
    };
    switch (row.kind) {
      case "post": {
        const post: SavedPostView = (row.post_id ? posts.get(row.post_id) : undefined) ?? { state: "unavailable", postId: row.post_id, message: SAVED_MESSAGES.postUnavailable };
        out.push({ ...base, kind: "post", post });
        break;
      }
      case "finding": {
        const finding: SavedFindingView = (row.finding_id ? findings.get(row.finding_id) : undefined) ?? {
          state: "unavailable",
          findingId: row.finding_id,
          message: SAVED_MESSAGES.findingUnavailable,
        };
        out.push({ ...base, kind: "finding", finding });
        break;
      }
      case "research": {
        const item: SavedResearchView = (row.session_id ? research.get(row.session_id) : undefined) ?? {
          state: "unavailable",
          sessionId: row.session_id,
          message: SAVED_MESSAGES.researchUnavailable,
        };
        out.push({ ...base, kind: "research", research: item });
        break;
      }
      case "draft": {
        const draft: SavedDraftView = (row.draft_id ? drafts.get(row.draft_id) : undefined) ?? { state: "unavailable", draftId: row.draft_id, message: SAVED_MESSAGES.draftUnavailable };
        out.push({ ...base, kind: "draft", draft });
        break;
      }
      default:
        // The table's check constraint allows no other kind.
        break;
    }
  }
  return out;
}
