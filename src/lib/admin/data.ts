import "server-only";
import type { Actor } from "@/lib/auth/actor";
import { audit } from "@/lib/events";
import { resolveRemovalRequest } from "@/lib/removals";
import { ResearchError } from "@/lib/research/errors";
import { svc, unwrap, unwrapRows } from "@/lib/supabase/service";
import { assertOperator } from "./guard";
import { isUuid } from "./queue";
import type { DataView, QuarantinedPostView, RemovalRequestView, TopicView } from "./types";

const REMOVALS_LIMIT = 100;
const TOPICS_LIMIT = 200;
const QUARANTINE_LIMIT = 100;
const FINDINGS_ROWS_CAP = 50_000;

export const TOPIC_STATUSES = ["active", "candidate", "paused", "merged"] as const;
export type TopicStatus = (typeof TOPIC_STATUSES)[number];

export function isTopicStatus(value: unknown): value is TopicStatus {
  return typeof value === "string" && (TOPIC_STATUSES as readonly string[]).includes(value);
}

/**
 * Whether removal decisions can be made from the console. Deciding (removing the post or creator
 * everywhere, or closing the request) is the removals module's work (`resolveRemovalRequest`);
 * the console only asks it.
 */
export const REMOVAL_DECISIONS_AVAILABLE = true;

/**
 * The `status_reason` the removals module writes on posts it takes out. Such a post must never be
 * put back from the quarantine list: that would undo a removal somebody asked for.
 * (src/lib/removals/index.ts, STATUS_REASON.)
 */
export const REMOVAL_STATUS_REASON = "removal_request";

/** Creator statuses whose posts may be put back into the library. */
const RELEASABLE_CREATOR_STATUSES: readonly string[] = ["active", "unavailable"];

/** Why a quarantined post cannot be released, or null when it can. */
export function releaseHold(post: { status_reason: string | null }, creatorStatus: string | null | undefined): string | null {
  if (post.status_reason === REMOVAL_STATUS_REASON) return "Taken out on a removal request.";
  if (creatorStatus === undefined || creatorStatus === null) return "Its creator is no longer in the library.";
  if (!RELEASABLE_CREATOR_STATUSES.includes(creatorStatus)) return creatorStatus === "removed" ? "Its creator was removed from the library." : "Its creator is set aside.";
  return null;
}

function chunks<T>(list: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

async function activeFindingsByTopic(topicIds: readonly string[]): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  let read = 0;
  for (const batch of chunks(topicIds, 50)) {
    for (let from = 0; read < FINDINGS_ROWS_CAP; from += 1000) {
      const rows = unwrapRows(
        await svc().from("findings").select("topic_id").eq("status", "active").in("topic_id", batch).order("id").range(from, from + 999),
        "count active findings",
      );
      read += rows.length;
      for (const r of rows) if (r.topic_id) counts.set(r.topic_id, (counts.get(r.topic_id) ?? 0) + 1);
      if (rows.length < 1000) break;
    }
  }
  return counts;
}

async function lastSweepByTopic(topicIds: readonly string[]): Promise<Map<string, string>> {
  const last = new Map<string, string>();
  for (const batch of chunks(topicIds, 100)) {
    const rows = unwrapRows(
      await svc().from("topic_lens_state").select("topic_id, last_run_at").in("topic_id", batch).not("last_run_at", "is", null),
      "read last sweeps",
    );
    for (const r of rows) {
      if (!r.last_run_at) continue;
      const prev = last.get(r.topic_id);
      if (!prev || Date.parse(r.last_run_at) > Date.parse(prev)) last.set(r.topic_id, r.last_run_at);
    }
  }
  return last;
}

/** Removal requests, topics and quarantined posts. */
export async function getData(actor: Actor | null, now: Date, opts: { topicStatus?: string | null; removals?: "open" | "all" } = {}): Promise<DataView> {
  assertOperator(actor);
  const topicStatus = isTopicStatus(opts.topicStatus) ? opts.topicStatus : null;

  let removalsQuery = svc().from("removal_requests").select("id, kind, reference, requester_email, reason, status, created_at, resolved_at");
  if (opts.removals !== "all") removalsQuery = removalsQuery.eq("status", "open");
  let topicsQuery = svc().from("topics").select("id, name, slug, status, origin, demand_score, follower_count, post_count, qualified_post_count");
  if (topicStatus) topicsQuery = topicsQuery.eq("status", topicStatus);

  const [removalRows, openCount, topicRows, statusCounts, quarantineRows] = await Promise.all([
    removalsQuery
      .order("created_at", { ascending: false })
      .limit(REMOVALS_LIMIT)
      .then((r) => unwrapRows(r, "load removal requests")),
    svc()
      .from("removal_requests")
      .select("id", { count: "exact", head: true })
      .eq("status", "open")
      .then((r) => {
        unwrap(r, "count open removal requests");
        return r.count ?? 0;
      }),
    topicsQuery
      .order("demand_score", { ascending: false })
      .order("name", { ascending: true })
      .limit(TOPICS_LIMIT)
      .then((r) => unwrapRows(r, "load topics")),
    Promise.all(
      TOPIC_STATUSES.map(async (status) => {
        const r = await svc().from("topics").select("id", { count: "exact", head: true }).eq("status", status);
        unwrap(r, "count topics");
        return [status, r.count ?? 0] as const;
      }),
    ),
    // Posts taken out on a removal request are not "set aside": they are listed with their request.
    svc()
      .from("posts")
      .select("id, platform_post_id, url, status, status_reason, updated_at, creator_id")
      .eq("status", "quarantined")
      .or(`status_reason.is.null,status_reason.neq.${REMOVAL_STATUS_REASON}`)
      .order("updated_at", { ascending: false })
      .limit(QUARANTINE_LIMIT)
      .then((r) => unwrapRows(r, "load quarantined posts")),
  ]);

  const topicIds = topicRows.map((t) => t.id);
  const creatorIds = [...new Set(quarantineRows.map((p) => p.creator_id))];
  const [findings, sweeps, creators] = await Promise.all([
    activeFindingsByTopic(topicIds),
    lastSweepByTopic(topicIds),
    creatorIds.length > 0
      ? svc()
          .from("creators")
          .select("id, handle, status")
          .in("id", creatorIds)
          .then((r) => unwrapRows(r, "load creator handles"))
      : Promise.resolve([] as { id: string; handle: string; status: string }[]),
  ]);
  const handles = new Map(creators.map((c) => [c.id, c.handle]));
  const creatorStatus = new Map(creators.map((c) => [c.id, c.status]));

  const removals: RemovalRequestView[] = removalRows.map((r) => ({
    id: r.id,
    kind: r.kind === "creator" ? "creator" : "post",
    reference: r.reference,
    requesterEmail: r.requester_email,
    reason: r.reason,
    status: r.status,
    createdAt: r.created_at,
    resolvedAt: r.resolved_at,
  }));

  const topics: TopicView[] = topicRows.map((t) => ({
    id: t.id,
    name: t.name,
    slug: t.slug,
    status: t.status,
    origin: t.origin,
    demand: Number(t.demand_score) || 0,
    followers: t.follower_count,
    posts: t.post_count,
    qualifiedPosts: t.qualified_post_count,
    lastSweepAt: sweeps.get(t.id) ?? null,
    activeFindings: findings.get(t.id) ?? 0,
  }));

  const quarantined: QuarantinedPostView[] = quarantineRows.map((p) => {
    const heldBecause = releaseHold(p, creatorStatus.get(p.creator_id));
    return {
      id: p.id,
      platformPostId: p.platform_post_id,
      url: p.url,
      handle: handles.get(p.creator_id) ?? null,
      status: p.status,
      reason: p.status_reason,
      updatedAt: p.updated_at,
      releasable: heldBecause === null,
      heldBecause,
    };
  });

  return {
    generatedAt: now.toISOString(),
    removals: { open: openCount, items: removals, decisionsAvailable: REMOVAL_DECISIONS_AVAILABLE },
    topics,
    topicCounts: Object.fromEntries(statusCounts),
    quarantined,
  };
}

/**
 * Operator action: switch a topic on (active: swept by background agents) or off (paused: kept,
 * not swept). Candidates can be activated; merged topics cannot change here.
 */
export async function setTopicActive(actor: Actor | null, topicId: string, active: boolean, now: Date): Promise<{ ok: boolean; message: string }> {
  assertOperator(actor);
  if (!isUuid(topicId)) return { ok: false, message: "That topic does not exist." };
  const rows = unwrapRows(await svc().from("topics").select("id, name, status").eq("id", topicId).limit(1), "load a topic");
  const topic = rows[0];
  if (!topic) return { ok: false, message: "That topic does not exist." };
  if (topic.status === "merged") return { ok: false, message: `"${topic.name}" was merged into another topic and cannot be switched on or off.` };
  const target = active ? "active" : "paused";
  if (topic.status === target) return { ok: true, message: `"${topic.name}" was already ${active ? "active" : "paused"}.` };
  const from = active ? ["candidate", "paused"] : ["active", "candidate"];
  const updated = unwrapRows(
    await svc().from("topics").update({ status: target, updated_at: now.toISOString() }).eq("id", topicId).in("status", from).select("id"),
    "change a topic's status",
  );
  if (updated.length === 0) return { ok: false, message: "The topic changed in the meantime. Reload and try again." };
  await audit(actor.userId, active ? "admin.topic.activate" : "admin.topic.deactivate", topicId, { from: topic.status, to: target });
  return { ok: true, message: active ? `"${topic.name}" is active and will be swept.` : `"${topic.name}" is paused and will not be swept.` };
}

/**
 * Operator action: put a quarantined post back into the library after checking it. Never a post
 * taken out on a removal request, and never a post whose creator was removed or set aside: that
 * would undo a removal.
 */
export async function releaseQuarantinedPost(actor: Actor | null, postId: string, now: Date): Promise<{ ok: boolean; message: string }> {
  assertOperator(actor);
  if (!isUuid(postId)) return { ok: false, message: "That post does not exist." };
  const post = unwrapRows(await svc().from("posts").select("id, status, status_reason, creator_id").eq("id", postId).limit(1), "load a quarantined post")[0];
  if (!post) return { ok: false, message: "That post does not exist." };
  if (post.status !== "quarantined") return { ok: false, message: "That post is not quarantined any more." };
  const creator = unwrapRows(await svc().from("creators").select("status").eq("id", post.creator_id).limit(1), "load the post's creator")[0];
  const held = releaseHold(post, creator?.status);
  if (held) return { ok: false, message: `This post cannot be released here. ${held}` };

  // Conditional on the state just checked, so a removal decided a moment ago is never undone.
  const updated = unwrapRows(
    await svc()
      .from("posts")
      .update({ status: "active", status_reason: null, updated_at: now.toISOString() })
      .eq("id", postId)
      .eq("status", "quarantined")
      .or(`status_reason.is.null,status_reason.neq.${REMOVAL_STATUS_REASON}`)
      .select("id"),
    "release a quarantined post",
  );
  if (updated.length === 0) return { ok: false, message: "That post changed in the meantime. Reload and try again." };
  await audit(actor.userId, "admin.post.release", postId, {});
  return { ok: true, message: "The post is back in the library." };
}

/**
 * Operator action: decide an open removal request. "remove" takes the post or creator out
 * everywhere; "reject" only closes the request. The removals module does the work and writes the
 * audit row ("removal.resolve"); deciding again the same way changes nothing.
 */
export async function decideRemovalRequest(actor: Actor | null, requestId: string, decision: string, now: Date): Promise<{ ok: boolean; message: string }> {
  assertOperator(actor);
  if (!isUuid(requestId)) return { ok: false, message: "That removal request does not exist." };
  if (decision !== "remove" && decision !== "reject") return { ok: false, message: "Choose to remove the content or reject the request." };
  try {
    const outcome = await resolveRemovalRequest(actor, requestId, decision, { now });
    const what = outcome.request.kind === "creator" ? "creator" : "post";
    if (outcome.alreadyDecided) return { ok: true, message: decision === "remove" ? "That request was already decided: removed." : "That request was already rejected." };
    if (decision === "reject") return { ok: true, message: "Request rejected. Nothing was removed." };
    if (!outcome.inLibrary) return { ok: true, message: `Request closed. The ${what} was not in the library.` };
    const parts = [
      outcome.creatorRemoved ? "creator removed" : null,
      `${outcome.postsQuarantined} post${outcome.postsQuarantined === 1 ? "" : "s"} taken out`,
      `${outcome.findingsHidden} finding${outcome.findingsHidden === 1 ? "" : "s"} hidden`,
      outcome.rankingRemoved ? "ranking entry removed" : null,
    ].filter((p): p is string => p !== null);
    return { ok: true, message: `Removed: ${parts.join(", ")}.` };
  } catch (err) {
    // The removals module's own refusals are written for operators ("already decided the other
    // way", "reference cannot be read", "does not exist"); anything else is unexpected.
    if (err instanceof ResearchError && (err.code === "not_found" || err.code === "invalid_input")) return { ok: false, message: err.message };
    throw err;
  }
}
