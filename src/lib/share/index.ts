import "server-only";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { Actor } from "@/lib/auth/actor";
import { handlesUnderRemoval } from "@/lib/creators/rankings";
import { parseCreatorReport } from "@/lib/creators/types";
import { env } from "@/lib/env";
import { describeError } from "@/lib/errors";
import { logEvent } from "@/lib/events";
import { ResearchError } from "@/lib/research/errors";
import { DraftContentSchema, DraftKindSchema, DraftPlatformSchema, ReportSchema } from "@/lib/research/types";
import type { Database } from "@/lib/supabase/database.types";
import { svc, unwrap, unwrapRows } from "@/lib/supabase/service";
import {
  MAX_ACTIVE_SHARES,
  SHARE_TOKEN_BYTES,
  SnapshotError,
  buildCreatorReportSnapshot,
  buildDraftSnapshot,
  buildResearchSnapshot,
  isShareToken,
  parseSnapshot,
  shareUrl,
  snapshotEvidence,
  snapshotHandles,
  withdrawEvidence,
  type ShareKind,
  type ShareListItem,
  type ShareSnapshot,
  type ShareSource,
  type SharedView,
} from "./types";

export * from "./types";

/**
 * Sharing: the explicit action that turns one finished piece of a customer's own work into a
 * public link.
 *
 * - `createShare` freezes a SNAPSHOT of the source at that moment, built by allow-list
 *   (`./types.ts`); the snapshot is the only thing a visitor can ever see. The same source shared
 *   again returns the link that is already active.
 * - `getSharedSnapshot` is the public read (no account). A revoked or unknown link, or one whose
 *   source was deleted (the share row goes with it), reads as nothing at all. Posts that left the
 *   library after sharing are withdrawn from the evidence before the snapshot is returned.
 * - `revokeShare` / `listShares` / `findShare` are for the link's owner only; for anyone else a
 *   link behaves as if it did not exist.
 */

type ShareRow = Database["intel"]["Tables"]["shares"]["Row"];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IN_CHUNK = 100;
const LIST_MAX = 200;
/** Creator statuses whose content is no longer shown anywhere. */
const GONE_STATUSES = new Set(["removed", "quarantined"]);

const SourceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("research"), runId: z.string() }),
  z.object({ kind: z.literal("creator_report"), reportId: z.string() }),
  z.object({ kind: z.literal("draft"), draftId: z.string() }),
]);

function notFound(): ResearchError {
  return new ResearchError("not_found", "We couldn't find that. It may have been deleted.");
}

function sourceId(source: ShareSource): string {
  switch (source.kind) {
    case "research":
      return source.runId;
    case "creator_report":
      return source.reportId;
    case "draft":
      return source.draftId;
  }
}

type SourceColumn = "run_id" | "creator_report_id" | "draft_id";

function sourceColumn(kind: ShareKind): SourceColumn {
  return kind === "research" ? "run_id" : kind === "creator_report" ? "creator_report_id" : "draft_id";
}

function sourceOf(row: Pick<ShareRow, "kind" | "run_id" | "creator_report_id" | "draft_id">): ShareSource | null {
  if (row.kind === "research" && row.run_id) return { kind: "research", runId: row.run_id };
  if (row.kind === "creator_report" && row.creator_report_id) return { kind: "creator_report", reportId: row.creator_report_id };
  if (row.kind === "draft" && row.draft_id) return { kind: "draft", draftId: row.draft_id };
  return null;
}

function shareKind(value: string): ShareKind {
  return value === "creator_report" || value === "draft" ? value : "research";
}

/* ------------------------------------------------------------------------------------------------
 * Loading the finished source (owner only)
 * ---------------------------------------------------------------------------------------------- */

type Prepared = { snapshot: ShareSnapshot; sessionId: string | null };

/**
 * Read the source through the customer's own client, filtered by their id, and freeze it.
 * Only the columns the snapshot needs are read: never the question, brief, request or cost.
 */
async function prepare(actor: Actor, source: ShareSource, now: Date): Promise<Prepared> {
  const id = sourceId(source);
  if (!UUID.test(id)) throw notFound();

  if (source.kind === "research") {
    const row = unwrap(
      await actor.db.from("research_runs").select("id, session_id, status, report").eq("id", id).eq("user_id", actor.userId).maybeSingle(),
      "load research for sharing",
    );
    if (!row) throw notFound();
    if (row.status !== "complete" && row.status !== "partial") {
      throw new ResearchError(
        "not_ready",
        row.status === "queued" || row.status === "running" ? "This research is still running. You can share it once the report is ready." : "This research has no report to share.",
      );
    }
    const report = ReportSchema.safeParse(row.report);
    if (!report.success) throw new ResearchError("not_ready", "This research has no report to share.");
    return { snapshot: buildResearchSnapshot({ report: report.data }, now), sessionId: row.session_id };
  }

  if (source.kind === "creator_report") {
    const row = unwrap(
      await actor.db.from("creator_reports").select("id, status, report").eq("id", id).eq("requested_by", actor.userId).maybeSingle(),
      "load creator report for sharing",
    );
    if (!row) throw notFound();
    if (row.status !== "complete") {
      throw new ResearchError("not_ready", row.status === "failed" ? "This creator report has nothing to share." : "This creator report is still being prepared. You can share it once it is ready.");
    }
    const report = parseCreatorReport(row.report);
    if (!report) throw new ResearchError("not_ready", "This creator report has nothing to share.");
    const handle = report.handle.replace(/^@+/, "").toLowerCase();
    if ((await goneHandles([handle])).has(handle) || (await handlesUnderRemoval([handle])).has(handle)) {
      throw new ResearchError("unavailable", "This creator's report can't be shared.");
    }
    return { snapshot: buildCreatorReportSnapshot({ report }, now), sessionId: null };
  }

  const row = unwrap(
    await actor.db.from("content_drafts").select("id, kind, platform, status, content").eq("id", id).eq("user_id", actor.userId).maybeSingle(),
    "load draft for sharing",
  );
  if (!row) throw notFound();
  if (row.status !== "ready") {
    throw new ResearchError("not_ready", row.status === "pending" ? "This content is still being written. You can share it once it is ready." : "This content has nothing to share.");
  }
  const kind = DraftKindSchema.safeParse(row.kind);
  const content = DraftContentSchema.safeParse(row.content);
  if (!kind.success || !content.success) throw new ResearchError("not_ready", "This content has nothing to share.");
  const platform = DraftPlatformSchema.safeParse(row.platform);
  return { snapshot: buildDraftSnapshot({ kind: kind.data, platform: platform.success ? platform.data : null, content: content.data }, now), sessionId: null };
}

/* ------------------------------------------------------------------------------------------------
 * Owner functions
 * ---------------------------------------------------------------------------------------------- */

/** The customer's active link for this source, oldest first (the one that stands). */
async function activeShareFor(actor: Actor, source: ShareSource): Promise<string | null> {
  const rows = unwrapRows(
    await actor.db
      .from("shares")
      .select("token")
      .eq("user_id", actor.userId)
      .eq("kind", source.kind)
      .eq(sourceColumn(source.kind), sourceId(source))
      .is("revoked_at", null)
      .order("created_at", { ascending: true })
      .order("token", { ascending: true })
      .limit(1),
    "find share link",
  );
  return rows[0]?.token ?? null;
}

function newToken(): string {
  return randomBytes(SHARE_TOKEN_BYTES).toString("base64url");
}

/**
 * Create a public link to a finished piece of the customer's own work, or return the link that is
 * already active for it.
 *
 * Errors (`ResearchError`, messages safe to show): "not_found" when the source does not exist for
 * this customer; "not_ready" while it is unfinished or has nothing to show; "allowance_reached"
 * with 50 active links; "unavailable" when it cannot be shared.
 */
export async function createShare(actor: Actor, input: ShareSource, opts: { now?: Date } = {}): Promise<{ token: string; url: string }> {
  const now = opts.now ?? new Date();
  const parsed = SourceSchema.safeParse(input);
  if (!parsed.success) throw notFound();
  const source: ShareSource = parsed.data;
  const site = env.siteUrl();

  let prepared: Prepared;
  try {
    prepared = await prepare(actor, source, now);
  } catch (err) {
    if (!(err instanceof SnapshotError)) throw err;
    // A stored item that passed its own checks but does not make a valid snapshot: a bug to fix,
    // never something to publish half-built. The event names the kind only, never the content.
    await logEvent("error", "share", "A finished item could not be turned into a shared snapshot", { kind: source.kind, error: err.message }, "share_snapshot_invalid");
    throw new ResearchError("unavailable", "This can't be shared right now. Please try again later.");
  }
  const { snapshot, sessionId } = prepared;
  const existing = await activeShareFor(actor, source);
  if (existing) return { token: existing, url: shareUrl(site, existing) };

  const active = await actor.db.from("shares").select("token", { count: "exact", head: true }).eq("user_id", actor.userId).is("revoked_at", null);
  unwrap(active, "count share links");
  if ((active.count ?? 0) >= MAX_ACTIVE_SHARES) {
    throw new ResearchError("allowance_reached", `You have ${MAX_ACTIVE_SHARES} active share links. Turn off one you no longer need to create another.`);
  }

  const db = svc();
  let token = "";
  for (let attempt = 0; attempt < 3 && token === ""; attempt += 1) {
    const candidate = newToken();
    const inserted = await db.from("shares").insert({
      token: candidate,
      user_id: actor.userId,
      kind: source.kind,
      // The session is recorded for research so that deleting the conversation removes the link.
      session_id: source.kind === "research" ? sessionId : null,
      run_id: source.kind === "research" ? source.runId : null,
      creator_report_id: source.kind === "creator_report" ? source.reportId : null,
      draft_id: source.kind === "draft" ? source.draftId : null,
      title: snapshot.title,
      snapshot,
    });
    if (!inserted.error) token = candidate;
    else if (inserted.error.code !== "23505") unwrap(inserted, "create share link");
  }
  if (token === "") throw new ResearchError("unavailable", "We couldn't create a link just now. Please try again.");

  // Two clicks at the same moment: the older link stands and this one is withdrawn.
  const standing = await activeShareFor(actor, source);
  if (standing && standing !== token) {
    unwrap(await db.from("shares").delete().eq("token", token).eq("user_id", actor.userId), "drop duplicate share link");
    token = standing;
  }
  return { token, url: shareUrl(site, token) };
}

/** The customer's active link for a source, or null (nothing is created). */
export async function findShare(actor: Actor, input: ShareSource): Promise<{ token: string; url: string } | null> {
  const parsed = SourceSchema.safeParse(input);
  if (!parsed.success || !UUID.test(sourceId(parsed.data))) return null;
  const token = await activeShareFor(actor, parsed.data);
  return token ? { token, url: shareUrl(env.siteUrl(), token) } : null;
}

/**
 * Turn a link off. Only its owner can; for anyone else it does not exist ("not_found"). Turning
 * off a link that is already off changes nothing. A revoked link behaves exactly like one that
 * never existed.
 */
export async function revokeShare(actor: Actor, token: string, opts: { now?: Date } = {}): Promise<{ token: string; revoked: true }> {
  if (!isShareToken(token)) throw notFound();
  const now = opts.now ?? new Date();
  const row = unwrap(
    await actor.db.from("shares").select("token, revoked_at").eq("token", token).eq("user_id", actor.userId).maybeSingle(),
    "load share link",
  );
  if (!row) throw notFound();
  if (row.revoked_at === null) {
    unwrap(
      await svc().from("shares").update({ revoked_at: now.toISOString() }).eq("token", token).eq("user_id", actor.userId).is("revoked_at", null).select("token"),
      "revoke share link",
    );
  }
  return { token, revoked: true };
}

/** The customer's links, newest first (revoked ones included, marked as such). */
export async function listShares(actor: Actor, opts: { limit?: number; activeOnly?: boolean } = {}): Promise<ShareListItem[]> {
  const asked = typeof opts.limit === "number" && Number.isFinite(opts.limit) ? Math.floor(opts.limit) : 100;
  const limit = Math.min(Math.max(asked, 1), LIST_MAX);
  let query = actor.db
    .from("shares")
    .select("token, kind, title, run_id, creator_report_id, draft_id, view_count, created_at, revoked_at")
    .eq("user_id", actor.userId);
  if (opts.activeOnly) query = query.is("revoked_at", null);
  const rows = unwrapRows(await query.order("created_at", { ascending: false }).order("token", { ascending: true }).limit(limit), "list share links");
  const site = env.siteUrl();
  return rows.map((row) => ({
    token: row.token,
    url: shareUrl(site, row.token),
    kind: shareKind(row.kind),
    title: row.title,
    source: sourceOf(row),
    createdAt: row.created_at,
    viewCount: row.view_count,
    revoked: row.revoked_at !== null,
    revokedAt: row.revoked_at,
  }));
}

/* ------------------------------------------------------------------------------------------------
 * Public read
 * ---------------------------------------------------------------------------------------------- */

/** Lower-case handles (of those given) whose creator was removed or set aside. */
async function goneHandles(handles: readonly string[]): Promise<Set<string>> {
  const out = new Set<string>();
  const wanted = [...new Set(handles.filter((h) => /^[a-z0-9_]{1,15}$/.test(h)))];
  for (let i = 0; i < wanted.length; i += IN_CHUNK) {
    const rows = unwrapRows(
      await svc().from("creators").select("handle_lower").eq("platform", "x").in("handle_lower", wanted.slice(i, i + IN_CHUNK)).in("status", [...GONE_STATUSES]),
      "check creators of a shared snapshot",
    );
    for (const row of rows) if (row.handle_lower) out.add(row.handle_lower);
  }
  return out;
}

/**
 * Library ids (of those given) that are no longer shown: quarantined or removed posts, posts of a
 * creator that was removed or set aside, and posts the library no longer holds.
 */
async function gonePosts(postIds: readonly string[]): Promise<Set<string>> {
  const wanted = [...new Set(postIds)];
  const gone = new Set(wanted.filter((id) => !UUID.test(id)));
  const valid = wanted.filter((id) => UUID.test(id));
  const live = new Set<string>();
  for (let i = 0; i < valid.length; i += IN_CHUNK) {
    const rows = unwrapRows(
      await svc().from("posts").select("id, status, creators(status)").in("id", valid.slice(i, i + IN_CHUNK)),
      "check posts of a shared snapshot",
    );
    for (const row of rows) {
      const creatorStatus = row.creators?.status ?? "active";
      if (!GONE_STATUSES.has(row.status) && !GONE_STATUSES.has(creatorStatus)) live.add(row.id);
    }
  }
  for (const id of valid) if (!live.has(id)) gone.add(id);
  return gone;
}

async function countView(token: string): Promise<void> {
  try {
    const { error } = await svc().rpc("share_viewed", { p_token: token });
    if (error) await logEvent("warn", "share", "Could not count a view of a shared link", { error: error.message }, "share_view_count_failed");
  } catch (err) {
    // Counting is best effort: it never fails the read.
    await logEvent("warn", "share", "Could not count a view of a shared link", { error: describeError(err) }, "share_view_count_failed");
  }
}

/**
 * What a visitor of a share link sees, or null when the link is unknown, revoked, its source was
 * deleted, or the snapshot can no longer be read. PUBLIC: takes no Actor and reads nothing but
 * the frozen snapshot. Posts that left the library since sharing are withdrawn from the evidence,
 * and a shared creator report stops resolving once that creator is removed or under a removal
 * request. Each read counts one view unless `countView` is false (use that for page metadata).
 */
export async function getSharedSnapshot(token: string, opts: { countView?: boolean } = {}): Promise<SharedView | null> {
  if (!isShareToken(token)) return null;
  const row = unwrap(
    await svc().from("shares").select("token, kind, title, snapshot, created_at").eq("token", token).is("revoked_at", null).maybeSingle(),
    "load shared snapshot",
  );
  if (!row) return null;
  const snapshot = parseSnapshot(row.snapshot);
  if (!snapshot || snapshot.kind !== row.kind) return null;

  const [postsGone, handlesGone, underRemoval] = await Promise.all([
    gonePosts(snapshotEvidence(snapshot).map((e) => e.post_id)),
    goneHandles(snapshotHandles(snapshot)),
    snapshot.kind === "creator_report" ? handlesUnderRemoval([snapshot.report.handle]) : Promise.resolve(new Set<string>()),
  ]);
  if (snapshot.kind === "creator_report") {
    const handle = snapshot.report.handle.replace(/^@+/, "").toLowerCase();
    if (handlesGone.has(handle) || underRemoval.has(handle)) return null;
  }

  const { snapshot: shown, withdrawn } = withdrawEvidence(snapshot, { postIds: postsGone, handles: handlesGone });
  if (opts.countView !== false) await countView(row.token);
  return { kind: shown.kind, title: shown.title, sharedAt: shown.shared_at, snapshot: shown, withdrawn };
}

/** For callers that want to tell a snapshot that cannot be built apart from other failures. */
export function isSnapshotError(err: unknown): err is SnapshotError {
  return err instanceof SnapshotError;
}
