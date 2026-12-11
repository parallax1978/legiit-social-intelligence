import "server-only";
import { z } from "zod";
import { assertOperator } from "@/lib/admin/guard";
import type { Actor } from "@/lib/auth/actor";
import { quarantinePost } from "@/lib/corpus";
import { parseHandle } from "@/lib/creators/handles";
import { describeError } from "@/lib/errors";
import { audit, logEvent } from "@/lib/events";
import { setFindingHidden } from "@/lib/feed/store";
import { canonicalPostUrl, isPlausiblePostId, isValidPostId, parsePostUrl, profileUrl } from "@/lib/intel/snowflake";
import { cleanText } from "@/lib/intel/validate";
import { hashForBucket, ipLimitKey, takeLimit } from "@/lib/limits";
import { ResearchError } from "@/lib/research/errors";
import type { Database } from "@/lib/supabase/database.types";
import { svc, unwrap, unwrapOne, unwrapRows } from "@/lib/supabase/service";

/**
 * Requests from the public to take a post or a creator out of Legiit Intelligence.
 *
 * - Anyone can ask (`submitRemovalRequest`), at most a few times a day from one network. The
 *   reference is stored in one canonical form (a post as https://x.com/i/status/<id>, a creator
 *   as @handle), so the same thing asked twice is one open request.
 * - The moment a request arrives, the thing it names stops being PUBLICLY promoted: a creator's
 *   public page and ranking entry are switched off, and findings that rest only on a named post
 *   are hidden. The content stays available to research until an operator decides.
 * - Operators list and decide requests (`listRemovalRequests`, `getRemovalRequest`,
 *   `resolveRemovalRequest`). For anyone else these behave as if nothing existed. "remove" takes
 *   the post or creator out everywhere (research, findings, saved views, the live evidence of
 *   shared snapshots); "reject" only closes the request. Every decision is audited.
 *
 * The requester's email and reason are private to operators: they are never copied into logs,
 * events or the audit trail. Reason text is untrusted and stored as plain text.
 */

/* ------------------------------------------------------------------------------------------------
 * Contracts
 * ---------------------------------------------------------------------------------------------- */

export type RemovalKind = "post" | "creator";
export type RemovalStatus = "open" | "done" | "rejected";
export type RemovalDecision = "remove" | "reject";

export const REMOVAL_LIMITS = {
  /** Requests one network (IPv4 address or IPv6 /64) may send per day. */
  requestsPerIpPerDay: 5,
  referenceMax: 500,
  emailMax: 254,
  reasonMax: 1000,
} as const;

export type RemovalRequestInput = {
  kind: RemovalKind;
  /** A post link or id (kind "post"), or a handle or profile link (kind "creator"). */
  reference: string;
  email?: string | null;
  reason?: string | null;
};

/** One request as an operator sees it. */
export type RemovalRequestView = {
  id: string;
  kind: RemovalKind;
  /** Canonical form: https://x.com/i/status/<id> or @handle (older rows: as received). */
  reference: string;
  /** Where to look at it on X, when the reference can be read. */
  link: string | null;
  requesterEmail: string | null;
  reason: string | null;
  status: RemovalStatus;
  createdAt: string;
  resolvedAt: string | null;
  resolvedBy: string | null;
};

export type RemovalRequestList = { items: RemovalRequestView[]; nextCursor: string | null };

export type RemovalEffects = {
  /** Whether the post or creator was in the library when the decision was made. */
  inLibrary: boolean;
  postsQuarantined: number;
  findingsHidden: number;
  creatorRemoved: boolean;
  rankingRemoved: boolean;
};

export type RemovalOutcome = RemovalEffects & {
  request: RemovalRequestView;
  decision: RemovalDecision;
  /** True when the request had already been decided this way; nothing was done again. */
  alreadyDecided: boolean;
};

/** What a request points at, once its reference has been read. */
export type RemovalTarget = { kind: "post"; postId: string; reference: string } | { kind: "creator"; handle: string; reference: string };

type RequestRow = Database["intel"]["Tables"]["removal_requests"]["Row"];

const REQUEST_COLUMNS = "id, kind, reference, requester_email, reason, status, created_at, resolved_at, resolved_by";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY_SECONDS = 86_400;
const STATUS_REASON = "removal_request";
/** Library ids read per request when looking at many posts or findings. */
const IN_CHUNK = 100;
/** Posts of one creator read per page while removing them. */
const POST_PAGE = 1000;
/** Upper bound on the posts of one creator handled in one decision. */
const MAX_CREATOR_POSTS = 50_000;
/** Upper bound on the findings checked in one decision. */
const MAX_FINDINGS = 5000;
/** Rows the API returns per read at most (PostgREST max_rows), whatever limit is asked for. */
const LINK_PAGE = 1000;
/** Pages of evidence links read for one group of findings before giving up on it. */
const MAX_LINK_PAGES = 50;

/* ------------------------------------------------------------------------------------------------
 * Reading references (pure)
 * ---------------------------------------------------------------------------------------------- */

/** The post id in a link or bare id. With `now`, ids that decode to a future time are refused. */
function postIdFrom(raw: string, now: Date | null): string | null {
  const text = raw.trim();
  if (text === "" || text.length > REMOVAL_LIMITS.referenceMax) return null;
  let id: string | null = null;
  if (isValidPostId(text)) id = text;
  else {
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`;
    id = parsePostUrl(withScheme)?.id ?? null;
  }
  if (id === null) return null;
  return now === null || isPlausiblePostId(id, now) ? id : null;
}

function readTarget(kind: RemovalKind, raw: unknown, now: Date | null): RemovalTarget | null {
  if (typeof raw !== "string" || raw.length > REMOVAL_LIMITS.referenceMax) return null;
  if (kind === "post") {
    const postId = postIdFrom(raw, now);
    return postId ? { kind: "post", postId, reference: canonicalPostUrl(null, postId) } : null;
  }
  const handle = parseHandle(raw);
  return handle ? { kind: "creator", handle, reference: `@${handle}` } : null;
}

/**
 * Read what a request points at: an X post link or post id (kind "post"), or a handle, @handle or
 * profile link (kind "creator"). Null when it is not one (a post id must decode to a publication
 * time that is not in the future). The returned `reference` is the canonical form that is stored
 * and compared.
 */
export function parseRemovalReference(kind: RemovalKind, raw: unknown, now: Date): RemovalTarget | null {
  return readTarget(kind, raw, now);
}

/** The rate-limit bucket of one visitor network. Holds only a keyed hash, never the address. */
export function removalRequestBucket(ip: string): string {
  return `removal:ip:${hashForBucket(`ip|${ipLimitKey(ip)}`)}`;
}

function linkFor(kind: RemovalKind, reference: string): string | null {
  const target = readTarget(kind, reference, null);
  if (!target) return null;
  return target.kind === "post" ? canonicalPostUrl(null, target.postId) : profileUrl(target.handle);
}

function toView(row: RequestRow): RemovalRequestView {
  const kind: RemovalKind = row.kind === "creator" ? "creator" : "post";
  const status: RemovalStatus = row.status === "done" || row.status === "rejected" ? row.status : "open";
  return {
    id: row.id,
    kind,
    reference: row.reference,
    link: linkFor(kind, row.reference),
    requesterEmail: row.requester_email,
    reason: row.reason,
    status,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
    resolvedBy: row.resolved_by,
  };
}

/* ------------------------------------------------------------------------------------------------
 * Public: asking for a removal
 * ---------------------------------------------------------------------------------------------- */

const InputSchema = z.object({
  kind: z.enum(["post", "creator"]),
  reference: z.string().max(10_000),
  email: z.string().max(10_000).nullish(),
  reason: z.string().max(50_000).nullish(),
});

const EmailSchema = z.email();

function invalid(message: string): ResearchError {
  return new ResearchError("invalid_input", message);
}

/**
 * Ask for a post or a creator to be removed. Public: no account needed. Returns the request id
 * (the existing one when the same thing is already waiting for a decision).
 *
 * Errors (`ResearchError`, messages safe to show): "invalid_input" for a reference, email or
 * reason that cannot be accepted; "allowance_reached" after 5 requests from one network in a day.
 */
export async function submitRemovalRequest(input: RemovalRequestInput, opts: { ip: string; now?: Date }): Promise<{ id: string }> {
  const now = opts.now ?? new Date();
  const parsed = InputSchema.safeParse(input);
  if (!parsed.success) throw invalid("Choose whether this is about a post or an account, and add its link or handle.");
  const data = parsed.data;

  const target = parseRemovalReference(data.kind, data.reference, now);
  if (!target) {
    throw invalid(
      data.kind === "post"
        ? "Enter the link to the post on X, for example https://x.com/name/status/1234567890."
        : "Enter the account's X handle, for example @name, or a link to its profile.",
    );
  }

  const rawEmail = (data.email ?? "").trim();
  let email: string | null = null;
  if (rawEmail !== "") {
    if (rawEmail.length > REMOVAL_LIMITS.emailMax || !EmailSchema.safeParse(rawEmail).success) throw invalid("Enter a valid email address, or leave it empty.");
    email = rawEmail.toLowerCase();
  }

  const reasonText = cleanText(data.reason ?? "", Number.MAX_SAFE_INTEGER);
  if (reasonText.length > REMOVAL_LIMITS.reasonMax) throw invalid("Please keep the reason under 1,000 characters.");
  const reason = reasonText === "" ? null : reasonText;

  const limit = await takeLimit(removalRequestBucket(opts.ip), { limit: REMOVAL_LIMITS.requestsPerIpPerDay, windowSeconds: DAY_SECONDS });
  if (!limit.allowed) throw new ResearchError("allowance_reached", "We have received several requests from your network today. Please try again tomorrow.");

  const db = svc();
  let id = await openRequestFor(target);
  if (!id) {
    const inserted = unwrapOne(
      await db.from("removal_requests").insert({ kind: target.kind, reference: target.reference, requester_email: email, reason, status: "open" }).select("id").single(),
      "store removal request",
    );
    id = inserted.id;
    // Two identical requests at the same moment: the older one stands, this one goes.
    const first = await openRequestFor(target);
    if (first && first !== id) {
      unwrap(await db.from("removal_requests").delete().eq("id", id).eq("status", "open").select("id"), "drop duplicate removal request");
      id = first;
    } else {
      await audit(null, "removal.submit", id, { kind: target.kind });
    }
  }

  // The precaution is idempotent and applied again for a repeated request, so a request whose
  // first attempt failed half-way is completed by the next one.
  try {
    await applyPrecaution(target, now);
  } catch (err) {
    await logEvent("error", "removals", "Could not apply the immediate precaution of a removal request", { requestId: id, kind: target.kind, error: describeError(err) }, "removal_precaution_failed");
  }
  return { id };
}

/** The oldest open request for exactly this canonical reference, if any. */
async function openRequestFor(target: RemovalTarget): Promise<string | null> {
  const rows = unwrapRows(
    await svc()
      .from("removal_requests")
      .select("id")
      .eq("kind", target.kind)
      .eq("reference", target.reference)
      .eq("status", "open")
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .limit(1),
    "find open removal request",
  );
  return rows[0]?.id ?? null;
}

/* ------------------------------------------------------------------------------------------------
 * Library lookups and changes
 * ---------------------------------------------------------------------------------------------- */

type PostRef = { id: string; status: string; creator_id: string };
type CreatorRef = { id: string; handle: string; status: string; is_public: boolean };

/** The library post with this X post id, whatever its status. */
async function findPost(postId: string): Promise<PostRef | null> {
  return unwrap(
    await svc().from("posts").select("id, status, creator_id").eq("platform", "x").eq("platform_post_id", postId).maybeSingle(),
    "find post for removal",
  );
}

/** The library creator with this (lower-case) handle, whatever its status. */
async function findCreator(handle: string): Promise<CreatorRef | null> {
  return unwrap(
    await svc().from("creators").select("id, handle, status, is_public").eq("platform", "x").eq("handle_lower", handle).maybeSingle(),
    "find creator for removal",
  );
}

function chunks<T>(list: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/**
 * The finding_posts links of the given posts (by: "post_id") or findings (by: "finding_id"), read
 * page by page in a stable order. The API returns at most 1,000 rows per read whatever limit is
 * asked for, so one read would silently drop links. `complete` is false when there were more than
 * `maxPages` pages: a finding must then not be judged on what was read.
 */
async function linksOf(
  by: "post_id" | "finding_id",
  ids: readonly string[],
  maxPages: number,
): Promise<{ links: { finding_id: string; post_id: string }[]; complete: boolean }> {
  const out: { finding_id: string; post_id: string }[] = [];
  for (let page = 0; page < maxPages; page += 1) {
    const rows = unwrapRows(
      await svc()
        .from("finding_posts")
        .select("finding_id, post_id")
        .in(by, [...ids])
        .order("finding_id", { ascending: true })
        .order("post_id", { ascending: true })
        .range(page * LINK_PAGE, page * LINK_PAGE + LINK_PAGE - 1),
      "load finding evidence",
    );
    out.push(...rows);
    if (rows.length < LINK_PAGE) return { links: out, complete: true };
  }
  return { links: out, complete: false };
}

/**
 * Hide every finding whose evidence consists ONLY of the given posts (findings that also rest on
 * other posts stay). Returns how many were hidden. A finding whose evidence cannot be read in full
 * is left alone rather than judged on part of it.
 */
async function hideFindingsRestingOnlyOn(postIds: ReadonlySet<string>): Promise<number> {
  if (postIds.size === 0) return 0;
  const db = svc();
  const findingIds = new Set<string>();
  for (const part of chunks([...postIds], IN_CHUNK)) {
    if (findingIds.size >= MAX_FINDINGS) break;
    // Candidates only: each one's full evidence is read below before anything is hidden.
    const { links } = await linksOf("post_id", part, Math.ceil(MAX_FINDINGS / LINK_PAGE));
    for (const link of links) findingIds.add(link.finding_id);
  }
  if (findingIds.size === 0) return 0;

  let hidden = 0;
  for (const part of chunks([...findingIds].slice(0, MAX_FINDINGS), IN_CHUNK)) {
    const [{ links, complete }, findings] = await Promise.all([
      linksOf("finding_id", part, MAX_LINK_PAGES),
      db.from("findings").select("id").in("id", part).neq("status", "hidden"),
    ]);
    if (!complete) {
      await logEvent("warn", "removals", "Some findings have too much evidence to check in one decision; they were left as they are", { findings: part.length }, "removal_findings_capped");
      continue;
    }
    const evidence = new Map<string, string[]>();
    for (const link of links) {
      const list = evidence.get(link.finding_id) ?? [];
      list.push(link.post_id);
      evidence.set(link.finding_id, list);
    }
    for (const finding of unwrapRows(findings, "load findings to hide")) {
      const posts = evidence.get(finding.id) ?? [];
      if (posts.length > 0 && posts.every((p) => postIds.has(p))) {
        await setFindingHidden(finding.id, true);
        hidden += 1;
      }
    }
  }
  return hidden;
}

/** Take a creator out of the rankings. True when a listed entry was changed. */
async function removeRankingEntry(creatorId: string, now: Date): Promise<boolean> {
  const rows = unwrapRows(
    await svc().from("ranking_entries").update({ status: "removed", updated_at: now.toISOString() }).eq("creator_id", creatorId).eq("status", "listed").select("creator_id"),
    "remove ranking entry",
  );
  return rows.length > 0;
}

/**
 * The immediate precaution: what the request names stops being publicly promoted, and nothing
 * else changes. A creator's public page and ranking entry are switched off; findings that rest
 * only on a named post are hidden. Idempotent.
 */
async function applyPrecaution(target: RemovalTarget, now: Date): Promise<void> {
  if (target.kind === "post") {
    const post = await findPost(target.postId);
    if (post) await hideFindingsRestingOnlyOn(new Set([post.id]));
    return;
  }
  const creator = await findCreator(target.handle);
  if (!creator) return;
  if (creator.is_public) {
    // Minimal change on the creator row (the library has no function for the public flag).
    unwrap(await svc().from("creators").update({ is_public: false }).eq("id", creator.id).eq("is_public", true).select("id"), "hide creator page");
  }
  await removeRankingEntry(creator.id, now);
}

async function removePost(target: Extract<RemovalTarget, { kind: "post" }>): Promise<RemovalEffects> {
  const post = await findPost(target.postId);
  if (!post) return { inLibrary: false, postsQuarantined: 0, findingsHidden: 0, creatorRemoved: false, rankingRemoved: false };
  const quarantined = await quarantinePost(post.id, STATUS_REASON);
  const findingsHidden = await hideFindingsRestingOnlyOn(new Set([post.id]));
  return { inLibrary: true, postsQuarantined: quarantined ? 1 : 0, findingsHidden, creatorRemoved: false, rankingRemoved: false };
}

/**
 * Remove a creator: the account is marked removed (so ingestion never stores it again), its page
 * is switched off, every post of it is set aside in bounded batches, findings resting only on its
 * posts are hidden and its ranking entry is removed. A creator the library has never seen is
 * recorded as removed, so a later search cannot bring it in.
 */
async function removeCreator(target: Extract<RemovalTarget, { kind: "creator" }>, now: Date): Promise<RemovalEffects> {
  const db = svc();
  let creator = await findCreator(target.handle);
  const inLibrary = creator !== null;
  if (!creator) {
    const inserted = await db
      .from("creators")
      .insert({ platform: "x", handle: target.handle, status: "removed", status_reason: STATUS_REASON, discovered_via: STATUS_REASON, is_public: false })
      .select("id, handle, status, is_public")
      .single();
    if (inserted.error && inserted.error.code !== "23505") unwrap(inserted, "record removed creator");
    creator = inserted.error ? await findCreator(target.handle) : inserted.data;
    if (!creator) throw new Error("record removed creator: the creator row could not be read back");
  }

  // Minimal change on the creator row itself (the library has no function for a creator's status).
  unwrap(
    await db.from("creators").update({ status: "removed", status_reason: STATUS_REASON, is_public: false }).eq("id", creator.id).select("id"),
    "mark creator removed",
  );

  // Every post of the creator, page by page; the active ones are set aside in small batches.
  const allPosts = new Set<string>();
  let quarantined = 0;
  let after: string | null = null;
  let truncated = false;
  for (;;) {
    const base = db.from("posts").select("id, status").eq("creator_id", creator.id);
    const page: { id: string; status: string }[] = unwrapRows(
      await (after ? base.gt("id", after) : base).order("id", { ascending: true }).limit(POST_PAGE),
      "list creator posts for removal",
    );
    for (const row of page) allPosts.add(row.id);
    const live = page.filter((p) => p.status === "active" || p.status === "unavailable").map((p) => p.id);
    for (const part of chunks(live, IN_CHUNK)) {
      const changed = unwrapRows(
        await db.from("posts").update({ status: "quarantined", status_reason: STATUS_REASON }).in("id", part).in("status", ["active", "unavailable"]).select("id"),
        "set aside creator posts",
      );
      quarantined += changed.length;
    }
    if (page.length < POST_PAGE) break;
    after = page[page.length - 1].id;
    if (allPosts.size >= MAX_CREATOR_POSTS) {
      truncated = true;
      break;
    }
  }

  const findingsHidden = await hideFindingsRestingOnlyOn(allPosts);
  const rankingRemoved = await removeRankingEntry(creator.id, now);
  await logEvent(
    truncated ? "warn" : "info",
    "removals",
    truncated ? "A creator was removed on request; some of its posts are left for the next decision" : "A creator was removed on request",
    { creatorId: creator.id, postsQuarantined: quarantined, findingsHidden },
    "creator_removed",
  );
  return { inLibrary, postsQuarantined: quarantined, findingsHidden, creatorRemoved: true, rankingRemoved };
}

/* ------------------------------------------------------------------------------------------------
 * Operators: listing and deciding
 * ---------------------------------------------------------------------------------------------- */

const TIMESTAMP = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}(?::?\d{2})?)$/;
const CursorSchema = z.object({ c: z.string().regex(TIMESTAMP), i: z.string().regex(UUID) });

function encodeCursor(createdAt: string, id: string): string {
  return Buffer.from(JSON.stringify({ c: createdAt, i: id }), "utf8").toString("base64url");
}

function decodeCursor(cursor: string | null | undefined): { c: string; i: string } | null {
  if (typeof cursor !== "string" || cursor === "" || cursor.length > 300) return null;
  try {
    const parsed = CursorSchema.safeParse(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Removal requests, newest first. Operators only; for anyone else this throws "not found". */
export async function listRemovalRequests(
  admin: Actor,
  filter: { status?: RemovalStatus; limit?: number; cursor?: string | null } = {},
): Promise<RemovalRequestList> {
  assertOperator(admin);
  const asked = typeof filter.limit === "number" && Number.isFinite(filter.limit) ? Math.floor(filter.limit) : 50;
  const limit = Math.min(Math.max(asked, 1), 100);
  const after = decodeCursor(filter.cursor);
  let query = svc().from("removal_requests").select(REQUEST_COLUMNS);
  if (filter.status === "open" || filter.status === "done" || filter.status === "rejected") query = query.eq("status", filter.status);
  // The cursor was validated above (timestamp and uuid shapes); the time is quoted for the filter syntax.
  if (after) query = query.or(`created_at.lt."${after.c}",and(created_at.eq."${after.c}",id.lt.${after.i})`);
  const rows = unwrapRows(
    await query.order("created_at", { ascending: false }).order("id", { ascending: false }).limit(limit + 1),
    "list removal requests",
  );
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return { items: page.map(toView), nextCursor: rows.length > limit && last ? encodeCursor(last.created_at, last.id) : null };
}

async function loadRequest(id: string): Promise<RequestRow | null> {
  if (!UUID.test(id)) return null;
  return unwrap(await svc().from("removal_requests").select(REQUEST_COLUMNS).eq("id", id).maybeSingle(), "load removal request");
}

/** One removal request, or null. Operators only; for anyone else this throws "not found". */
export async function getRemovalRequest(admin: Actor, id: string): Promise<RemovalRequestView | null> {
  assertOperator(admin);
  const row = await loadRequest(id);
  return row ? toView(row) : null;
}

const NO_EFFECTS: RemovalEffects = { inLibrary: false, postsQuarantined: 0, findingsHidden: 0, creatorRemoved: false, rankingRemoved: false };

/**
 * Decide an open request. "remove" takes the post or creator out everywhere; "reject" only closes
 * the request (nothing that the precaution changed is restored, except that housekeeping may make
 * a creator's page public again once no request stands against it). Operators only; for anyone
 * else this throws "not found". Deciding a request again the same way changes nothing; deciding
 * it the other way is refused.
 */
export async function resolveRemovalRequest(admin: Actor, id: string, decision: RemovalDecision, opts: { now?: Date } = {}): Promise<RemovalOutcome> {
  assertOperator(admin);
  if (decision !== "remove" && decision !== "reject") throw invalid("Choose to remove the content or reject the request.");
  const now = opts.now ?? new Date();
  const finalStatus: RemovalStatus = decision === "remove" ? "done" : "rejected";

  const row = await loadRequest(id);
  if (!row) throw new ResearchError("not_found", "That removal request does not exist.");
  const settled = (current: RequestRow): RemovalOutcome => {
    if (current.status !== finalStatus) throw invalid("This request has already been decided.");
    return { ...NO_EFFECTS, request: toView(current), decision, alreadyDecided: true };
  };
  if (row.status !== "open") return settled(row);

  const kind: RemovalKind = row.kind === "creator" ? "creator" : "post";
  let effects = NO_EFFECTS;
  if (decision === "remove") {
    // Stored references were checked on the way in; older rows are read as they are.
    const target = readTarget(kind, row.reference, null);
    if (!target) throw invalid("This request's link or handle cannot be read, so nothing can be removed automatically. Reject it, or remove the content by hand.");
    effects = target.kind === "post" ? await removePost(target) : await removeCreator(target, now);
  }

  const updated = unwrapRows(
    await svc()
      .from("removal_requests")
      .update({ status: finalStatus, resolved_by: admin.userId, resolved_at: now.toISOString() })
      .eq("id", row.id)
      .eq("status", "open")
      .select(REQUEST_COLUMNS),
    "decide removal request",
  );
  const current = updated[0];
  if (!current) {
    // Another operator decided it a moment ago.
    const latest = await loadRequest(row.id);
    if (!latest) throw new ResearchError("not_found", "That removal request does not exist.");
    return settled(latest);
  }

  await audit(admin.userId, "removal.resolve", row.id, {
    decision,
    kind,
    reference: row.reference,
    inLibrary: effects.inLibrary,
    postsQuarantined: effects.postsQuarantined,
    findingsHidden: effects.findingsHidden,
    creatorRemoved: effects.creatorRemoved,
    rankingRemoved: effects.rankingRemoved,
  });
  return { ...effects, request: toView(current), decision, alreadyDecided: false };
}
