import "server-only";
import type { Actor } from "@/lib/auth/actor";
import { isUuid, uniqueIds } from "@/lib/corpus";
import { svc, unwrapRows } from "@/lib/supabase/service";
import type { Finding } from "./types";

/**
 * One customer's own state on findings: what they have seen, what they dismissed, what they saved.
 *
 * Findings are shared; this state is private (intel.user_finding_state, intel.saved_items). Every
 * read here goes through `actor.db` and every write through the service client, and each one is
 * filtered by `actor.userId` explicitly. Nothing a customer does here changes a finding itself.
 */

/** At most this many findings are marked seen per call. */
export const MAX_SEEN_PER_CALL = 100;
/** A finding counts as "new" to a customer for this long after it was first shown to them. */
export const NEW_FOR_MS = 24 * 3_600_000;
/** `profiles.last_seen_at` is moved at most this often. */
const LAST_SEEN_EVERY_MS = 3_600_000;
/** Ids per `in (...)` filter: keeps request URLs well inside proxy limits. */
const CHUNK = 100;
/** Dismissals considered when leaving findings out (newest first). */
const MAX_DISMISSALS = 1000;

export type FindingState = {
  /** When the finding was first shown to this customer; null when never. */
  seenAt: Date | null;
  dismissed: boolean;
  saved: boolean;
};

function chunks<T>(list: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

function toDate(value: string | null): Date | null {
  if (!value) return null;
  const t = Date.parse(value);
  return Number.isFinite(t) ? new Date(t) : null;
}

/**
 * "Seen" in the product's sense: first shown to this customer more than a day ago. A finding stays
 * "new" for its first 24 hours on the customer's screen, and is new while never shown. Pure.
 */
export function isSeen(seenAt: Date | null, now: Date): boolean {
  return seenAt !== null && now.getTime() - seenAt.getTime() >= NEW_FOR_MS;
}

/**
 * Attach `seen` and `saved` to findings, and leave out the ones the customer dismissed when asked
 * to. Findings without a state row are unseen and unsaved. Returns new objects. Pure.
 */
export function applyState(findings: readonly Finding[], states: ReadonlyMap<string, FindingState>, now: Date, opts: { dropDismissed: boolean }): Finding[] {
  const out: Finding[] = [];
  for (const finding of findings) {
    const state = states.get(finding.id);
    if (opts.dropDismissed && state?.dismissed) continue;
    out.push({ ...finding, seen: isSeen(state?.seenAt ?? null, now), saved: state?.saved ?? false });
  }
  return out;
}

/** The customer's state on these findings (only rows of this customer are read). */
export async function loadFindingState(actor: Actor, findingIds: readonly string[]): Promise<Map<string, FindingState>> {
  const out = new Map<string, FindingState>();
  const ids = uniqueIds(findingIds);
  for (const part of chunks(ids, CHUNK)) {
    const [stateRows, savedRows] = await Promise.all([
      actor.db.from("user_finding_state").select("finding_id, seen_at, dismissed_at").eq("user_id", actor.userId).in("finding_id", part),
      actor.db.from("saved_items").select("finding_id").eq("user_id", actor.userId).eq("kind", "finding").in("finding_id", part),
    ]);
    for (const row of unwrapRows(stateRows, "load finding state")) {
      out.set(row.finding_id, { seenAt: toDate(row.seen_at), dismissed: row.dismissed_at !== null, saved: false });
    }
    for (const row of unwrapRows(savedRows, "load saved findings")) {
      if (!row.finding_id) continue;
      const current = out.get(row.finding_id) ?? { seenAt: null, dismissed: false, saved: false };
      out.set(row.finding_id, { ...current, saved: true });
    }
  }
  return out;
}

/**
 * Of these finding ids, the ones that are current: active (not hidden, expired or superseded) and
 * within their validity. Optionally only findings on the given topics. Shared rows: service client.
 */
export async function currentFindingIds(findingIds: readonly string[], now: Date, opts: { topicIds?: readonly string[] } = {}): Promise<Set<string>> {
  const out = new Set<string>();
  const ids = uniqueIds(findingIds);
  if (ids.length === 0 || (opts.topicIds && opts.topicIds.length === 0)) return out;
  for (const part of chunks(ids, CHUNK)) {
    let query = svc().from("findings").select("id").in("id", part).eq("status", "active").or(`valid_until.is.null,valid_until.gt.${now.toISOString()}`);
    if (opts.topicIds) query = query.in("topic_id", [...opts.topicIds]);
    for (const row of unwrapRows(await query, "check current findings")) out.add(row.id);
  }
  return out;
}

/**
 * Current findings this customer dismissed (optionally only on the given topics), newest dismissal
 * first. Used to leave them out of everything the customer is shown.
 */
export async function currentDismissedIds(actor: Actor, now: Date, opts: { topicIds?: readonly string[] } = {}): Promise<string[]> {
  const rows = unwrapRows(
    await actor.db
      .from("user_finding_state")
      .select("finding_id")
      .eq("user_id", actor.userId)
      .not("dismissed_at", "is", null)
      .order("dismissed_at", { ascending: false })
      .limit(MAX_DISMISSALS),
    "load dismissed findings",
  );
  const dismissed = rows.map((r) => r.finding_id);
  if (dismissed.length === 0) return [];
  const current = await currentFindingIds(dismissed, now, opts);
  return dismissed.filter((id) => current.has(id));
}

/** True when a finding exists and an operator has not hidden it (any age). */
async function findingExists(findingId: string): Promise<boolean> {
  const rows = unwrapRows(await svc().from("findings").select("id").eq("id", findingId).neq("status", "hidden").limit(1), "check finding");
  return rows.length > 0;
}

/**
 * Record that findings were shown to the customer. `seen_at` is set only where it is still empty —
 * a finding's first showing is never moved — and only for current findings (other ids are
 * ignored). At most MAX_SEEN_PER_CALL ids per call; extra ids are ignored.
 * Returns how many findings were newly marked.
 */
export async function markSeen(actor: Actor, findingIds: readonly string[], opts: { now?: Date } = {}): Promise<{ marked: number }> {
  const now = opts.now ?? new Date();
  const ids = uniqueIds(findingIds).slice(0, MAX_SEEN_PER_CALL);
  if (ids.length === 0) return { marked: 0 };
  const at = now.toISOString();

  for (let attempt = 0; attempt < 2; attempt++) {
    const current = [...(await currentFindingIds(ids, now))];
    if (current.length === 0) return { marked: 0 };
    // New rows first (an existing row, dismissed or seen, is left alone here) …
    const inserted = await svc()
      .from("user_finding_state")
      .upsert(
        current.map((findingId) => ({ user_id: actor.userId, finding_id: findingId, seen_at: at })),
        { onConflict: "user_id,finding_id", ignoreDuplicates: true },
      )
      .select("finding_id");
    // A finding removed between the check and the write: check again once.
    if (inserted.error?.code === "23503" && attempt === 0) continue;
    const created = unwrapRows(inserted, "mark findings seen");
    // … then rows that exist without a first showing (for example a dismissal).
    const updated = unwrapRows(
      await svc().from("user_finding_state").update({ seen_at: at }).eq("user_id", actor.userId).in("finding_id", current).is("seen_at", null).select("finding_id"),
      "mark findings seen",
    );
    return { marked: created.length + updated.length };
  }
  return { marked: 0 };
}

/**
 * Hide a finding from this customer until they restore it. Returns false when the finding does not
 * exist. Dismissing twice keeps the first dismissal.
 */
export async function dismissFinding(actor: Actor, findingId: string, opts: { now?: Date } = {}): Promise<boolean> {
  if (!isUuid(findingId)) return false;
  const now = opts.now ?? new Date();
  if (!(await findingExists(findingId))) return false;
  const at = now.toISOString();
  const inserted = await svc()
    .from("user_finding_state")
    .upsert({ user_id: actor.userId, finding_id: findingId, dismissed_at: at }, { onConflict: "user_id,finding_id", ignoreDuplicates: true })
    .select("finding_id");
  if (inserted.error?.code === "23503") return false; // removed a moment ago
  unwrapRows(inserted, "dismiss finding");
  unwrapRows(
    await svc().from("user_finding_state").update({ dismissed_at: at }).eq("user_id", actor.userId).eq("finding_id", findingId).is("dismissed_at", null).select("finding_id"),
    "dismiss finding",
  );
  return true;
}

/** Bring back a finding the customer dismissed. Returns false when it was not dismissed by them. */
export async function restoreFinding(actor: Actor, findingId: string): Promise<boolean> {
  if (!isUuid(findingId)) return false;
  const rows = unwrapRows(
    await svc().from("user_finding_state").update({ dismissed_at: null }).eq("user_id", actor.userId).eq("finding_id", findingId).not("dismissed_at", "is", null).select("finding_id"),
    "restore finding",
  );
  return rows.length > 0;
}

/**
 * Note that the customer was here (`profiles.last_seen_at`, used to choose whose briefing to
 * write). One conditional update that changes the row at most once an hour. Returns true when it
 * moved.
 */
export async function touchLastSeen(actor: Actor, opts: { now?: Date } = {}): Promise<boolean> {
  const now = opts.now ?? new Date();
  const before = new Date(now.getTime() - LAST_SEEN_EVERY_MS).toISOString();
  const rows = unwrapRows(
    await svc()
      .from("profiles")
      .update({ last_seen_at: now.toISOString() })
      .eq("user_id", actor.userId)
      .or(`last_seen_at.is.null,last_seen_at.lt.${before}`)
      .select("user_id"),
    "note last visit",
  );
  return rows.length > 0;
}
