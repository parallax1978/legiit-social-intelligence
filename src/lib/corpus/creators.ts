import "server-only";
import { normalizeHandle } from "@/lib/intel/snowflake";
import { cleanText } from "@/lib/intel/validate";
import { svc, unwrap } from "@/lib/supabase/service";
import { CREATOR_COLUMNS, isQualifiedClass, isUuid, mapChunks, mapCreator, toCount, toDate, uniqueIds, type CreatorRow } from "./mappers";
import type { LibraryCreator } from "./types";

/**
 * Stored creators (public X accounts). Readers return only active creators: an account that was
 * removed, became unavailable or was set aside by an integrity check is never handed out.
 */

const IN_CHUNK = 100;
const WRITE_CHUNK = 200;
const PAGE = 1000;

/** The active creator with this library id, or null. */
export async function getCreator(id: string): Promise<LibraryCreator | null> {
  const found = await getCreators([id]);
  return found[0] ?? null;
}

/** Active creators by library id, in the order asked for. Unknown and unavailable ids are simply absent. */
export async function getCreators(ids: readonly string[]): Promise<LibraryCreator[]> {
  const wanted = uniqueIds(ids);
  if (wanted.length === 0) return [];
  const db = svc();
  const rows = await mapChunks(wanted, IN_CHUNK, async (part): Promise<CreatorRow[]> =>
    unwrap(await db.from("creators").select(CREATOR_COLUMNS).in("id", part).eq("status", "active"), "load creators") ?? [],
  );
  const byId = new Map<string, LibraryCreator>();
  for (const row of rows) byId.set(row.id, mapCreator(row));
  return wanted.map((id) => byId.get(id)).filter((c): c is LibraryCreator => c !== undefined);
}

/** The active creator with this handle (with or without @, any letter case), or null. */
export async function getCreatorByHandle(handle: string): Promise<LibraryCreator | null> {
  const clean = normalizeHandle(handle);
  if (!clean) return null;
  const rows: CreatorRow[] =
    unwrap(
      await svc().from("creators").select(CREATOR_COLUMNS).eq("platform", "x").eq("handle_lower", clean.toLowerCase()).eq("status", "active").limit(1),
      "load creator by handle",
    ) ?? [];
  return rows.length > 0 ? mapCreator(rows[0]) : null;
}

/** Make free text safe to use inside a LIKE pattern: wildcards are matched literally. */
function likeLiteral(text: string): string {
  return text.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/**
 * Find active creators by handle or display name (case-insensitive, anywhere in the text).
 * Best matches first: the exact handle, then handles starting with the text, then the rest by
 * audience size. The search text is treated as literal text, never as a pattern or a filter.
 */
export async function searchCreators(q: string, limit: number): Promise<LibraryCreator[]> {
  const max = Number.isFinite(limit) ? Math.min(Math.max(Math.floor(limit), 0), 100) : 0;
  // "*" is a wildcard in the query syntax and cannot be escaped there, so it is dropped.
  const text = cleanText(q, 60).replace(/[\s*]+/g, " ").trim().replace(/^@+/, "");
  if (max === 0 || text.length === 0) return [];

  const db = svc();
  const handlePart = text.toLowerCase().replace(/[^a-z0-9_]/g, "");
  const byHandle = async (): Promise<CreatorRow[]> =>
    handlePart.length === 0
      ? []
      : unwrap(
          await db
            .from("creators")
            .select(CREATOR_COLUMNS)
            .eq("platform", "x")
            .eq("status", "active")
            .ilike("handle_lower", `%${likeLiteral(handlePart)}%`)
            .order("followers", { ascending: false, nullsFirst: false })
            .order("handle_lower", { ascending: true })
            .limit(max),
          "search creators by handle",
        ) ?? [];
  const byName = async (): Promise<CreatorRow[]> =>
    unwrap(
      await db
        .from("creators")
        .select(CREATOR_COLUMNS)
        .eq("platform", "x")
        .eq("status", "active")
        .ilike("display_name", `%${likeLiteral(text)}%`)
        .order("followers", { ascending: false, nullsFirst: false })
        .order("handle_lower", { ascending: true })
        .limit(max),
      "search creators by name",
    ) ?? [];
  const [handleRows, nameRows] = await Promise.all([byHandle(), byName()]);

  const found = new Map<string, LibraryCreator>();
  for (const row of [...handleRows, ...nameRows]) if (!found.has(row.id)) found.set(row.id, mapCreator(row));
  const rank = (c: LibraryCreator): number => {
    const h = c.handle.toLowerCase();
    if (handlePart.length > 0 && h === handlePart) return 0;
    if (handlePart.length > 0 && h.startsWith(handlePart)) return 1;
    return 2;
  };
  return [...found.values()]
    .sort((a, b) => rank(a) - rank(b) || (b.followers ?? -1) - (a.followers ?? -1) || a.handle.localeCompare(b.handle))
    .slice(0, max);
}

/**
 * Recount each creator's post counters from the posts the library actually holds:
 *   post_count            active posts
 *   qualified_post_count  active posts in any class other than "Low reach"
 *   outlier_post_count    active posts classed as breakouts
 * Call it after ingesting or assessing posts of these creators.
 */
export async function touchCreatorCounters(creatorIds: readonly string[]): Promise<void> {
  const wanted = uniqueIds(creatorIds);
  if (wanted.length === 0) return;
  const db = svc();

  const counts = new Map<string, { posts: number; qualified: number; outliers: number }>();
  await mapChunks(wanted, 50, async (part) => {
    // Keyset paging over the creators' active posts: bounded requests, no per-creator queries.
    let after: string | null = null;
    for (;;) {
      const base = db.from("posts").select("id, creator_id, classification").in("creator_id", part).eq("status", "active");
      const rows: { id: string; creator_id: string; classification: string | null }[] =
        unwrap(await (after ? base.gt("id", after) : base).order("id", { ascending: true }).limit(PAGE), "count creator posts") ?? [];
      for (const row of rows) {
        const c = counts.get(row.creator_id) ?? { posts: 0, qualified: 0, outliers: 0 };
        c.posts += 1;
        if (isQualifiedClass(row.classification)) c.qualified += 1;
        if (row.classification === "verified_outlier") c.outliers += 1;
        counts.set(row.creator_id, c);
      }
      if (rows.length < PAGE) break;
      after = rows[rows.length - 1].id;
    }
    return [];
  });

  // One statement per batch. The handle is sent along only because the statement is an upsert on
  // the id and the column is required; it is read here and written back unchanged.
  const existing = await mapChunks(wanted, IN_CHUNK, async (part) => unwrap(await db.from("creators").select("id, handle").in("id", part), "load creators for counters") ?? []);
  const rows = existing.map((c) => {
    const n = counts.get(c.id) ?? { posts: 0, qualified: 0, outliers: 0 };
    return { id: c.id, handle: c.handle, post_count: n.posts, qualified_post_count: n.qualified, outlier_post_count: n.outliers };
  });
  await mapChunks(rows, WRITE_CHUNK, async (part) => {
    unwrap(await db.from("creators").upsert(part, { onConflict: "id" }), "store creator counters");
    return [];
  });
}

export type FollowerPoint = { observedAt: Date; followers: number; following: number | null };

/**
 * The creator's follower count over time, oldest first — only real, timestamped observations
 * (at most the 1000 most recent). Growth may be reported from these points and from nothing else.
 */
export async function followerHistory(creatorId: string): Promise<FollowerPoint[]> {
  if (!isUuid(creatorId)) return [];
  const rows =
    unwrap(
      await svc()
        .from("creator_snapshots")
        .select("observed_at, followers, following")
        .eq("creator_id", creatorId)
        .not("followers", "is", null)
        .order("observed_at", { ascending: false })
        .limit(1000),
      "load follower history",
    ) ?? [];
  const points: FollowerPoint[] = [];
  for (const row of rows) {
    const observedAt = toDate(row.observed_at);
    const followers = toCount(row.followers);
    if (observedAt && followers !== null) points.push({ observedAt, followers, following: toCount(row.following) });
  }
  return points.reverse();
}
