import "server-only";
import type { Actor } from "@/lib/auth/actor";
import { getCreatorByHandle, getCreators, getTopic, ingestOutcome, isUuid, listCreatorPosts, mapChunks, uniqueIds, type LibraryCreator, type LibraryPost } from "@/lib/corpus";
import { ProviderError } from "@/lib/errors";
import { logEvent } from "@/lib/events";
import { countFindingsByTopic, listFindings } from "@/lib/feed/store";
import type { Finding } from "@/lib/feed/types";
import { isProvenExample } from "@/lib/intel/qualify";
import { profileUrl } from "@/lib/intel/snowflake";
import { CLASSIFICATION_LABEL } from "@/lib/intel/types";
import { buckets, takeLimit } from "@/lib/limits";
import { ResearchError } from "@/lib/research/errors";
import { buildEvidenceItems, toEvidenceRow, type EvidenceRow } from "@/lib/research/evidence";
import { originForSource, providerConfigured } from "@/lib/saved/posts";
import type { SaveSource } from "@/lib/saved/types";
import { getPolicy } from "@/lib/settings/store";
import type { Tables } from "@/lib/supabase/database.types";
import { svc, unwrap, unwrapOne, unwrapRows } from "@/lib/supabase/service";
import { fetchProfile, recordCallOutcome, type CallContext } from "@/lib/xai";
import {
  WATCHLIST_LIMITS,
  WATCHLIST_MESSAGES,
  capPerTopic,
  normalizeWatchlistName,
  parseGradeSummary,
  parseWatchHandle,
  pickActivity,
  type ActivityCandidate,
  type ActivityGroup,
  type CreatorActivity,
  type CreatorGradeSummary,
  type TopicActivity,
  type WatchedCreatorView,
  type WatchedTopicView,
  type WatchlistItemView,
  type WatchlistSummary,
  type WatchlistView,
} from "./types";

export * from "./types";

/**
 * Watchlists: named lists of creators and topics a customer keeps an eye on. Optional — nothing else
 * in the product depends on them, except that the background Metrics Refresher reads
 * `watchlist_items` itself to give watched creators' fresh posts priority.
 *
 * Every function takes the Actor first; lists and items are read through `actor.db` filtered by
 * `actor.userId` and written through the service client after an ownership check. Somebody else's
 * list or item behaves exactly like one that does not exist. Viewing a list shows only what the
 * library already holds: it never reads anything from X.
 */

const LIST_COLUMNS = "id, user_id, name, created_at, updated_at" as const;
type ListRow = Pick<Tables<"watchlists">, "id" | "user_id" | "name" | "created_at" | "updated_at">;
const ITEM_COLUMNS = "id, watchlist_id, user_id, kind, creator_id, topic_id, created_at" as const;
type ItemRow = Pick<Tables<"watchlist_items">, "id" | "watchlist_id" | "user_id" | "kind" | "creator_id" | "topic_id" | "created_at">;

const DAY_MS = 86_400_000;
const DAY_SECONDS = 86_400;
const IN_CHUNK = 100;
/** Recent posts read per watched creator to choose its best few from. */
const POSTS_READ_PER_CREATOR = 40;
/** Findings read in one request before topics short of their few are asked for one by one. */
const FINDINGS_BATCH = 200;
const BLOCKED: ReadonlySet<string> = new Set(["removed", "quarantined"]);

/** The per-customer daily counter of account lookups for watchlists. */
export function watchReadBucket(userId: string): string {
  return buckets.watchRead(userId);
}

export type WatchOptions = {
  now?: Date;
  /** Where the request came from (for cost attribution of a lookup). Default "app". */
  source?: SaveSource;
  call?: Partial<CallContext>;
};

/* ------------------------------------------------------------------------------------------------
 * Helpers
 * ---------------------------------------------------------------------------------------------- */

function iso(value: string): string {
  return new Date(value).toISOString();
}

function listNotFound(): ResearchError {
  return new ResearchError("not_found", WATCHLIST_MESSAGES.notFound);
}

async function loadOwnList(actor: Actor, id: string): Promise<ListRow | null> {
  if (!isUuid(id)) return null;
  const rows = unwrapRows(await actor.db.from("watchlists").select(LIST_COLUMNS).eq("id", id.toLowerCase()).eq("user_id", actor.userId).limit(1), "load watchlist");
  return rows[0] ?? null;
}

async function loadItems(actor: Actor, listIds: readonly string[]): Promise<ItemRow[]> {
  if (listIds.length === 0) return [];
  return unwrapRows(
    await actor.db
      .from("watchlist_items")
      .select(ITEM_COLUMNS)
      .eq("user_id", actor.userId)
      .in("watchlist_id", [...listIds])
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .limit(1000),
    "load watchlist items",
  );
}

function summarize(list: ListRow, items: readonly ItemRow[]): WatchlistSummary {
  const mine = items.filter((i) => i.watchlist_id === list.id);
  const creatorCount = mine.filter((i) => i.kind === "creator").length;
  const topicCount = mine.filter((i) => i.kind === "topic").length;
  return { id: list.id, name: list.name, itemCount: mine.length, creatorCount, topicCount, createdAt: iso(list.created_at), updatedAt: iso(list.updated_at) };
}

async function touchList(actor: Actor, listId: string, now: Date): Promise<void> {
  unwrap(await svc().from("watchlists").update({ updated_at: now.toISOString() }).eq("id", listId).eq("user_id", actor.userId).select("id"), "touch watchlist");
}

async function countItems(actor: Actor, listId: string): Promise<number> {
  const result = await actor.db.from("watchlist_items").select("id", { count: "exact", head: true }).eq("user_id", actor.userId).eq("watchlist_id", listId);
  unwrap(result, "count watchlist items");
  return result.count ?? 0;
}

async function ensureRoomForItem(actor: Actor, listId: string): Promise<void> {
  if ((await countItems(actor, listId)) >= WATCHLIST_LIMITS.maxItems) throw new ResearchError("allowance_reached", WATCHLIST_MESSAGES.itemLimit);
}

async function findItem(actor: Actor, listId: string, kind: "creator" | "topic", targetId: string): Promise<ItemRow | null> {
  const query = actor.db.from("watchlist_items").select(ITEM_COLUMNS).eq("user_id", actor.userId).eq("watchlist_id", listId).eq("kind", kind);
  const rows = unwrapRows(await (kind === "creator" ? query.eq("creator_id", targetId) : query.eq("topic_id", targetId)).limit(1), "load watchlist item");
  return rows[0] ?? null;
}

/** Add an item, or return the one already there (duplicates are a no-op). Ownership was checked by the caller. */
async function storeItem(actor: Actor, list: ListRow, kind: "creator" | "topic", targetId: string, now: Date): Promise<ItemRow> {
  const existing = await findItem(actor, list.id, kind, targetId);
  if (existing) return existing;
  await ensureRoomForItem(actor, list.id);
  const inserted = await svc()
    .from("watchlist_items")
    .insert({
      watchlist_id: list.id,
      user_id: actor.userId,
      kind,
      creator_id: kind === "creator" ? targetId : null,
      topic_id: kind === "topic" ? targetId : null,
    })
    .select(ITEM_COLUMNS)
    .single();
  if (inserted.error?.code === "23505") {
    const again = await findItem(actor, list.id, kind, targetId);
    if (again) return again;
  }
  const row = unwrapOne(inserted, "add watchlist item");
  await touchList(actor, list.id, now);
  return row;
}

/* ------------------------------------------------------------------------------------------------
 * Lists
 * ---------------------------------------------------------------------------------------------- */

/** The customer's watchlists, oldest first, with how many creators and topics each holds. */
export async function listWatchlists(actor: Actor): Promise<WatchlistSummary[]> {
  const lists = unwrapRows(
    await actor.db.from("watchlists").select(LIST_COLUMNS).eq("user_id", actor.userId).order("created_at", { ascending: true }).order("id", { ascending: true }).limit(100),
    "list watchlists",
  );
  const items = await loadItems(
    actor,
    lists.map((l) => l.id),
  );
  return lists.map((l) => summarize(l, items));
}

/** Make a watchlist (name 1–60 characters; at most 10 lists). */
export async function createWatchlist(actor: Actor, name: string, opts: { now?: Date } = {}): Promise<WatchlistSummary> {
  const now = opts.now ?? new Date();
  const clean = normalizeWatchlistName(name);
  const counted = await actor.db.from("watchlists").select("id", { count: "exact", head: true }).eq("user_id", actor.userId);
  unwrap(counted, "count watchlists");
  if ((counted.count ?? 0) >= WATCHLIST_LIMITS.maxLists) throw new ResearchError("allowance_reached", WATCHLIST_MESSAGES.listLimit);
  const row = unwrapOne(
    await svc().from("watchlists").insert({ user_id: actor.userId, name: clean, created_at: now.toISOString(), updated_at: now.toISOString() }).select(LIST_COLUMNS).single(),
    "create watchlist",
  );
  return summarize(row, []);
}

/** Rename one of the customer's watchlists. Unknown, or somebody else's → "not_found". */
export async function renameWatchlist(actor: Actor, id: string, name: string, opts: { now?: Date } = {}): Promise<WatchlistSummary> {
  const now = opts.now ?? new Date();
  const clean = normalizeWatchlistName(name);
  const list = await loadOwnList(actor, id);
  if (!list) throw listNotFound();
  const rows = unwrapRows(
    await svc().from("watchlists").update({ name: clean, updated_at: now.toISOString() }).eq("id", list.id).eq("user_id", actor.userId).select(LIST_COLUMNS),
    "rename watchlist",
  );
  if (!rows[0]) throw listNotFound();
  return summarize(rows[0], await loadItems(actor, [list.id]));
}

/** Delete one of the customer's watchlists and everything on it. Unknown, or somebody else's → "not_found". */
export async function deleteWatchlist(actor: Actor, id: string): Promise<void> {
  const list = await loadOwnList(actor, id);
  if (!list) throw listNotFound();
  unwrap(await svc().from("watchlists").delete().eq("id", list.id).eq("user_id", actor.userId).select("id"), "delete watchlist");
}

/* ------------------------------------------------------------------------------------------------
 * Items
 * ---------------------------------------------------------------------------------------------- */

/**
 * Watch a creator, by handle or profile link. An account the library knows is added at once. An
 * account it has never seen is looked up once on X (confirmed email required; at most 20 lookups
 * per customer per day) and stored through the ingestion gate. When the account cannot be read,
 * nothing is added and "unavailable" says what to do.
 */
export async function addCreator(actor: Actor, watchlistId: string, handleOrUrl: string, opts: WatchOptions = {}): Promise<WatchlistItemView> {
  const now = opts.now ?? new Date();
  const list = await loadOwnList(actor, watchlistId);
  if (!list) throw listNotFound();
  const handle = parseWatchHandle(handleOrUrl);
  if (!handle) throw new ResearchError("invalid_input", WATCHLIST_MESSAGES.invalidHandle);

  let creator = await getCreatorByHandle(handle);
  if (!creator) {
    const stored = unwrapRows(await svc().from("creators").select("id, status").eq("platform", "x").eq("handle_lower", handle.toLowerCase()).limit(1), "look up creator");
    if (stored[0] && BLOCKED.has(stored[0].status)) throw new ResearchError("unavailable", WATCHLIST_MESSAGES.blockedCreator);
    if (!actor.emailVerified) throw new ResearchError("not_verified", "Confirm your email address to watch accounts we haven't measured yet.");
    // Checked before the paid lookup: an account that could not be added would be money spent for nothing.
    await ensureRoomForItem(actor, list.id);
    creator = await lookUpCreator(actor, handle, now, opts);
  }
  const row = await storeItem(actor, list, "creator", creator.id, now);
  return (await resolveItems([row], now)).items[0];
}

/** One lookup of an account the library has never seen. Returns the stored creator. */
async function lookUpCreator(actor: Actor, handle: string, now: Date, opts: WatchOptions): Promise<LibraryCreator> {
  const unavailable = () => new ResearchError("unavailable", WATCHLIST_MESSAGES.lookupUnavailable);
  if (!providerConfigured()) throw unavailable();
  const policy = await getPolicy();
  // The same switch that holds new research and creator reports holds every paid read a customer starts.
  if (policy.pauses.userResearch) throw new ResearchError("paused", WATCHLIST_MESSAGES.lookupsPaused);
  const limit = await takeLimit(watchReadBucket(actor.userId), { limit: WATCHLIST_LIMITS.lookupsPerDay, windowSeconds: DAY_SECONDS });
  if (!limit.allowed) {
    throw new ResearchError(
      "allowance_reached",
      `You can add up to ${WATCHLIST_LIMITS.lookupsPerDay} accounts we haven't measured yet each day, and you've reached that for today. Accounts we already know can still be added. Try again tomorrow.`,
    );
  }
  const ctx: CallContext = { ...opts.call, origin: opts.call?.origin ?? originForSource(opts.source ?? "app"), userId: actor.userId };
  let response;
  try {
    response = await fetchProfile(ctx, { model: policy.models.search, today: now.toISOString().slice(0, 10), handle });
  } catch (err) {
    if (err instanceof ProviderError) {
      if (err.isBilling) {
        await logEvent("error", "watchlists", "An account could not be looked up for a customer's watchlist: the provider reports a billing problem", { kind: err.kind }, "provider_billing");
      }
      throw unavailable();
    }
    throw err;
  }
  if (!response.data.usable) throw unavailable();
  await ingestOutcome({
    outcome: response.data,
    callId: response.callId,
    source: "profile",
    discoveredVia: "watchlist",
    policy,
    now,
    onlyHandle: handle,
    recordOutcome: recordCallOutcome,
  });
  const creator = await getCreatorByHandle(handle);
  if (!creator) throw unavailable();
  return creator;
}

/** Watch a topic. The topic must be active (a merged topic is watched as the topic it became). */
export async function addTopic(actor: Actor, watchlistId: string, topicId: string, opts: { now?: Date } = {}): Promise<WatchlistItemView> {
  const now = opts.now ?? new Date();
  const list = await loadOwnList(actor, watchlistId);
  if (!list) throw listNotFound();
  const topic = isUuid(topicId) ? await getTopic(topicId) : null;
  if (!topic || topic.status !== "active") throw new ResearchError("not_found", WATCHLIST_MESSAGES.topicNotFound);
  const row = await storeItem(actor, list, "topic", topic.id, now);
  return (await resolveItems([row], now)).items[0];
}

/** Take a creator or topic off a watchlist. Unknown, or somebody else's → "not_found". */
export async function removeItem(actor: Actor, watchlistId: string, itemId: string, opts: { now?: Date } = {}): Promise<void> {
  const now = opts.now ?? new Date();
  const list = await loadOwnList(actor, watchlistId);
  if (!list) throw listNotFound();
  if (!isUuid(itemId)) throw new ResearchError("not_found", WATCHLIST_MESSAGES.itemNotFound);
  const rows = unwrapRows(
    await actor.db.from("watchlist_items").select("id").eq("id", itemId.toLowerCase()).eq("watchlist_id", list.id).eq("user_id", actor.userId).limit(1),
    "load watchlist item",
  );
  if (!rows[0]) throw new ResearchError("not_found", WATCHLIST_MESSAGES.itemNotFound);
  unwrap(await svc().from("watchlist_items").delete().eq("id", rows[0].id).eq("user_id", actor.userId).select("id"), "remove watchlist item");
  await touchList(actor, list.id, now);
}

/* ------------------------------------------------------------------------------------------------
 * Viewing a list
 * ---------------------------------------------------------------------------------------------- */

type TopicInfo = { id: string; slug: string; name: string; status: "active" | "candidate" | "paused" | "merged" };

const TOPIC_STATUSES: ReadonlySet<string> = new Set(["active", "candidate", "paused", "merged"]);

async function loadTopics(ids: readonly string[]): Promise<Map<string, TopicInfo>> {
  const out = new Map<string, TopicInfo>();
  if (ids.length === 0) return out;
  const rows = await mapChunks(ids, IN_CHUNK, async (part) => unwrapRows(await svc().from("topics").select("id, slug, name, status").in("id", part), "load watched topics"));
  for (const row of rows) {
    if (row.status === "merged") {
      // Rare: the subject was folded into another. Show the topic it became.
      const merged = await getTopic(row.id);
      if (merged) out.set(row.id, { id: merged.id, slug: merged.slug, name: merged.name, status: merged.status });
      continue;
    }
    if (TOPIC_STATUSES.has(row.status)) out.set(row.id, { id: row.id, slug: row.slug, name: row.name, status: row.status as TopicInfo["status"] });
  }
  return out;
}

async function loadGrades(ids: readonly string[]): Promise<Map<string, CreatorGradeSummary>> {
  const out = new Map<string, CreatorGradeSummary>();
  if (ids.length === 0) return out;
  const rows = await mapChunks(ids, IN_CHUNK, async (part) =>
    unwrapRows(await svc().from("creators").select("id, grade").in("id", part).eq("status", "active"), "load creator grades"),
  );
  for (const row of rows) {
    const grade = parseGradeSummary(row.grade);
    if (grade) out.set(row.id, grade);
  }
  return out;
}

type Resolved = {
  items: WatchlistItemView[];
  creators: Map<string, LibraryCreator>;
  topics: Map<string, TopicInfo>;
};

async function resolveItems(rows: readonly ItemRow[], now: Date): Promise<Resolved> {
  const creatorIds = uniqueIds(rows.map((r) => r.creator_id));
  const topicIds = uniqueIds(rows.map((r) => r.topic_id));
  const [creatorList, grades, topics] = await Promise.all([getCreators(creatorIds), loadGrades(creatorIds), loadTopics(topicIds)]);
  const creators = new Map(creatorList.map((c) => [c.id, c]));
  const counts = await countFindingsByTopic(uniqueIds([...topics.values()].map((t) => t.id)), now);

  const items: WatchlistItemView[] = [];
  for (const row of rows) {
    const addedAt = iso(row.created_at);
    if (row.kind === "creator") {
      const c = row.creator_id ? creators.get(row.creator_id) : undefined;
      const view: WatchedCreatorView = c
        ? {
            itemId: row.id,
            kind: "creator",
            addedAt,
            creator: {
              state: "available",
              id: c.id,
              handle: c.handle,
              displayName: c.displayName,
              url: profileUrl(c.handle),
              followers: c.followers,
              followersObservedAt: c.followers !== null && c.followersObservedAt ? c.followersObservedAt.toISOString() : null,
              grade: grades.get(c.id) ?? null,
            },
          }
        : { itemId: row.id, kind: "creator", addedAt, creator: { state: "unavailable", id: row.creator_id, message: WATCHLIST_MESSAGES.creatorUnavailable } };
      items.push(view);
    } else if (row.kind === "topic") {
      const t = row.topic_id ? topics.get(row.topic_id) : undefined;
      const view: WatchedTopicView = t
        ? { itemId: row.id, kind: "topic", addedAt, topic: { state: "available", id: t.id, slug: t.slug, name: t.name, status: t.status, findingCount: counts.get(t.id) ?? 0 } }
        : { itemId: row.id, kind: "topic", addedAt, topic: { state: "unavailable", id: row.topic_id, message: WATCHLIST_MESSAGES.topicUnavailable } };
      items.push(view);
    }
  }
  return { items, creators, topics };
}

function activityGroup(row: EvidenceRow): ActivityGroup {
  if (isProvenExample(row.assessment)) return 0;
  return row.assessment.classification === "emerging" ? 1 : 2;
}

async function creatorActivity(creators: readonly LibraryCreator[], now: Date, since: Date | null): Promise<CreatorActivity[]> {
  if (creators.length === 0) return [];
  const from = new Date(now.getTime() - WATCHLIST_LIMITS.activityDays * DAY_MS);
  // One bounded read per creator, six at a time.
  const posts = await mapChunks(creators, 1, async ([creator]) => listCreatorPosts(creator.id, { since: from, limit: POSTS_READ_PER_CREATOR }));
  type Candidate = ActivityCandidate & { row: EvidenceRow; post: LibraryPost };
  const candidates: Candidate[] = [];
  for (const post of posts) {
    // Only measured posts in a class that may be shown: never a Low reach post, never one not yet classed.
    const row = toEvidenceRow(post, null);
    if (!row) continue;
    candidates.push({ id: post.id, creatorId: post.creatorId, postedAt: post.postedAt.getTime(), group: activityGroup(row), row, post });
  }
  const chosen = pickActivity(candidates, { perCreator: WATCHLIST_LIMITS.postsPerCreator, total: WATCHLIST_LIMITS.postsTotal });
  if (chosen.length === 0) return [];
  const evidence = await buildEvidenceItems(chosen.map((c) => c.row));
  return chosen.map((c, i) => ({
    creatorId: c.creatorId,
    handle: c.post.handle,
    evidence: evidence[i],
    classLabel: CLASSIFICATION_LABEL[c.row.assessment.classification],
    proven: c.group === 0,
    isNew: since !== null && c.post.firstSeenAt.getTime() > since.getTime(),
  }));
}

async function topicActivity(topicIds: readonly string[], now: Date, since: Date | null): Promise<TopicActivity[]> {
  if (topicIds.length === 0) return [];
  const perTopic = WATCHLIST_LIMITS.findingsPerTopic;
  const batch = await listFindings({ topicIds: [...topicIds], order: "recent", limit: FINDINGS_BATCH }, now);
  let found: Finding[] = batch;
  if (batch.length >= FINDINGS_BATCH) {
    // A busy topic filled the batch: ask the topics still short of their few on their own.
    const have = new Map<string, number>();
    for (const f of batch) if (f.topic) have.set(f.topic.id, (have.get(f.topic.id) ?? 0) + 1);
    const counts = await countFindingsByTopic([...topicIds], now);
    const short = topicIds.filter((id) => (have.get(id) ?? 0) < Math.min(perTopic, counts.get(id) ?? 0));
    const extra = await mapChunks(short, 1, async ([id]) => listFindings({ topicIds: [id], order: "recent", limit: perTopic }, now));
    const seen = new Set(batch.map((f) => f.id));
    found = [...batch, ...extra.filter((f) => !seen.has(f.id))];
  }
  const items = found
    .filter((f): f is Finding & { topic: NonNullable<Finding["topic"]> } => f.topic !== null)
    .sort((a, b) => Date.parse(b.lastConfirmedAt) - Date.parse(a.lastConfirmedAt) || (a.id < b.id ? -1 : 1))
    .map((finding) => ({ topicId: finding.topic.id, finding, isNew: since !== null && Date.parse(finding.firstSeenAt) > since.getTime() }));
  return capPerTopic(items, perTopic);
}

/**
 * One of the customer's watchlists with its creators and topics, and what the library holds about
 * them: watched creators' measured posts of the last 14 days (proven examples first, then early
 * signals; at most 5 per creator, 40 in all) and watched topics' newest findings (at most 3 each).
 * `since` (for example the customer's last visit) marks what is new. Null when the list is unknown
 * or somebody else's. Never reads anything from X.
 */
export async function getWatchlist(actor: Actor, id: string, opts: { now?: Date; since?: Date | null } = {}): Promise<WatchlistView | null> {
  const now = opts.now ?? new Date();
  const since = opts.since instanceof Date && Number.isFinite(opts.since.getTime()) ? opts.since : null;
  const list = await loadOwnList(actor, id);
  if (!list) return null;
  const rows = await loadItems(actor, [list.id]);
  const resolved = await resolveItems(rows, now);

  const watchedCreators = rows.map((r) => (r.creator_id ? resolved.creators.get(r.creator_id) : undefined)).filter((c): c is LibraryCreator => c !== undefined);
  const watchedTopicIds = uniqueIds(rows.map((r) => (r.topic_id ? resolved.topics.get(r.topic_id)?.id : undefined)));
  const [posts, findings] = await Promise.all([creatorActivity(watchedCreators, now, since), topicActivity(watchedTopicIds, now, since)]);

  return {
    id: list.id,
    name: list.name,
    createdAt: iso(list.created_at),
    updatedAt: iso(list.updated_at),
    items: resolved.items,
    activity: { windowDays: WATCHLIST_LIMITS.activityDays, posts, findings },
  };
}
