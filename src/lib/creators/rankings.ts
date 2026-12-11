import "server-only";
import { z } from "zod";
import type { Actor } from "@/lib/auth/actor";
import { audit } from "@/lib/events";
import { ResearchError } from "@/lib/research/errors";
import { svc, unwrap, unwrapRows } from "@/lib/supabase/service";
import { parseHandle } from "./handles";
import type { GradeLetter, MyRankingEntry, RankingItem, RankingList } from "./types";

/**
 * Voluntary creator rankings. A creator appears only after someone proved they could edit the
 * account's bio (verify.ts) and only while the entry is listed, the account is active, it has a
 * grade, and nobody has asked for it to be removed. Who listed an account is never shown.
 *
 * `ranking_entries` has no customer-readable policy: every read here uses the service client, and
 * the customer's own entries are filtered by `submitted_by` explicitly.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GRADES = new Set<string>(["A", "B", "C", "D"]);
const MAX_PAGE = 100;

function toGrade(value: unknown): GradeLetter | null {
  return typeof value === "string" && GRADES.has(value) ? (value as GradeLetter) : null;
}

function toScore(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function pageSize(limit: number | undefined, fallback: number): number {
  const n = typeof limit === "number" && Number.isFinite(limit) ? Math.floor(limit) : fallback;
  return Math.min(Math.max(n, 1), MAX_PAGE);
}

/* ------------------------------------------------------------------------------------------------
 * Removal requests
 * ---------------------------------------------------------------------------------------------- */

/** Loose removal-request matches are read in pages of this size, up to this many pages per 25 handles. */
const REMOVAL_PAGE = 1000;
const REMOVAL_MAX_PAGES = 50;

/**
 * The handles (of those given, lower case) that someone has asked to remove: an open request
 * (the precaution applies while an operator decides) or one that was carried out.
 */
export async function handlesUnderRemoval(handles: readonly string[]): Promise<Set<string>> {
  const wanted = [...new Set(handles.map((h) => parseHandle(h)).filter((h): h is string => h !== null))];
  const found = new Set<string>();
  const confirm = (rows: readonly { reference: string }[], inPart: ReadonlySet<string>) => {
    for (const row of rows) {
      const handle = parseHandle(row.reference);
      if (handle && inPart.has(handle)) found.add(handle);
    }
  };
  for (let i = 0; i < wanted.length; i += 25) {
    const part = wanted.slice(i, i + 25);
    const inPart = new Set(part);
    // The stored form ("@handle", lower case): matched exactly, so it can never be cut off.
    confirm(
      unwrapRows(
        await svc()
          .from("removal_requests")
          .select("reference")
          .eq("kind", "creator")
          .in("status", ["open", "done"])
          .in(
            "reference",
            part.map((h) => `@${h}`),
          ),
        "find removal requests",
      ),
      inPart,
    );
    // Any other form (a profile link, a bare handle): matched loosely, then confirmed exactly.
    // Handles hold only [a-z0-9_]: safe inside a filter expression. A short handle appears inside
    // many references, so the matches are read page by page rather than cut off at a fixed number.
    const rest = part.filter((h) => !found.has(h));
    for (let page = 0; rest.length > 0 && page < REMOVAL_MAX_PAGES; page++) {
      const rows = unwrapRows(
        await svc()
          .from("removal_requests")
          .select("id, reference")
          .eq("kind", "creator")
          .in("status", ["open", "done"])
          .or(rest.map((h) => `reference.ilike.*${h}*`).join(","))
          .order("id", { ascending: true })
          .range(page * REMOVAL_PAGE, (page + 1) * REMOVAL_PAGE - 1),
        "find removal requests",
      );
      confirm(rows, inPart);
      if (rows.length < REMOVAL_PAGE) break;
    }
  }
  return found;
}


export async function isUnderRemoval(handle: string): Promise<boolean> {
  const h = parseHandle(handle);
  return h !== null && (await handlesUnderRemoval([h])).has(h);
}

/* ------------------------------------------------------------------------------------------------
 * Public list
 * ---------------------------------------------------------------------------------------------- */

const CursorSchema = z.object({ s: z.number().finite(), i: z.string().regex(UUID) });

function encodeCursor(score: number, creatorId: string): string {
  return Buffer.from(JSON.stringify({ s: score, i: creatorId }), "utf8").toString("base64url");
}

function decodeCursor(cursor: string | null | undefined): { s: number; i: string } | null {
  if (typeof cursor !== "string" || cursor === "" || cursor.length > 200) return null;
  try {
    const parsed = CursorSchema.safeParse(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * Listed creators with a grade, best score first. Removed entries, accounts that are not active
 * and accounts under a removal request never appear.
 */
export async function listRankings(opts: { topicId?: string | null; limit?: number; cursor?: string | null } = {}): Promise<RankingList> {
  const limit = pageSize(opts.limit, 50);
  if (opts.topicId !== undefined && opts.topicId !== null && !UUID.test(opts.topicId)) return { items: [], nextCursor: null };
  const after = decodeCursor(opts.cursor);

  let query = svc()
    .from("ranking_entries")
    .select("creator_id, score, grade, updated_at, creators!inner(handle, display_name, followers, status)")
    .eq("status", "listed")
    .not("grade", "is", null)
    .not("score", "is", null)
    .eq("creators.status", "active");
  if (opts.topicId) query = query.eq("topic_id", opts.topicId);
  if (after) query = query.or(`score.lt.${after.s},and(score.eq.${after.s},creator_id.gt.${after.i})`);
  const rows = unwrapRows(
    await query.order("score", { ascending: false }).order("creator_id", { ascending: true }).limit(limit + 1),
    "list rankings",
  );

  const page = rows.slice(0, limit);
  const blocked = await handlesUnderRemoval(page.map((r) => r.creators.handle));
  const items: RankingItem[] = [];
  for (const r of page) {
    const grade = toGrade(r.grade);
    const score = toScore(r.score);
    if (grade === null || score === null) continue;
    if (blocked.has(r.creators.handle.toLowerCase())) continue;
    items.push({
      handle: r.creators.handle,
      displayName: r.creators.display_name,
      followers: typeof r.creators.followers === "number" && r.creators.followers >= 0 ? r.creators.followers : null,
      grade,
      score,
      updatedAt: r.updated_at,
    });
  }
  const last = page[page.length - 1];
  const lastScore = last ? toScore(last.score) : null;
  return { items, nextCursor: rows.length > limit && last && lastScore !== null ? encodeCursor(lastScore, last.creator_id) : null };
}

/** 1-based position of a listed creator among everything shown in the rankings, or null when it is not shown. */
export async function rankingPosition(creatorId: string): Promise<{ position: number; score: number; grade: GradeLetter } | null> {
  if (!UUID.test(creatorId)) return null;
  const own = unwrapRows(
    await svc()
      .from("ranking_entries")
      .select("score, grade, creators!inner(handle, status)")
      .eq("creator_id", creatorId)
      .eq("status", "listed")
      .eq("creators.status", "active")
      .limit(1),
    "load ranking entry",
  )[0];
  if (!own) return null;
  const grade = toGrade(own.grade);
  const score = toScore(own.score);
  if (grade === null || score === null) return null;
  if (await isUnderRemoval(own.creators.handle)) return null;

  // Ahead: higher score, or the same score and listed first by the tie-break.
  const ahead = unwrapRows(
    await svc()
      .from("ranking_entries")
      .select("creator_id, creators!inner(handle, status)")
      .eq("status", "listed")
      .not("grade", "is", null)
      .eq("creators.status", "active")
      .or(`score.gt.${score},and(score.eq.${score},creator_id.lt.${creatorId})`)
      .limit(10_000),
    "count rankings ahead",
  );
  const blocked = await handlesUnderRemoval(ahead.map((r) => r.creators.handle));
  const counted = ahead.filter((r) => !blocked.has(r.creators.handle.toLowerCase())).length;
  return { position: counted + 1, score, grade };
}

/* ------------------------------------------------------------------------------------------------
 * Entries
 * ---------------------------------------------------------------------------------------------- */

/** List (or keep listing) a creator, recording who proved control of the bio most recently. */
export async function upsertRankingEntry(input: {
  creatorId: string;
  submittedBy: string;
  topicId: string | null;
  grade: GradeLetter | null;
  score: number | null;
  now: Date;
}): Promise<void> {
  const at = input.now.toISOString();
  unwrap(
    await svc()
      .from("ranking_entries")
      .upsert(
        {
          creator_id: input.creatorId,
          submitted_by: input.submittedBy,
          topic_id: input.topicId,
          status: "listed",
          grade: input.grade,
          score: input.score === null ? null : Math.round(input.score),
          opted_in_at: at,
          updated_at: at,
        },
        { onConflict: "creator_id" },
      ),
    "list creator in rankings",
  );
}

/** Keep a listed entry's grade in step with the newest complete report. No grade: the entry stops showing. */
export async function refreshRankingEntry(creatorId: string, input: { grade: GradeLetter | null; score: number | null; now: Date }): Promise<void> {
  const hasGrade = input.grade !== null && input.score !== null;
  unwrap(
    await svc()
      .from("ranking_entries")
      .update({
        grade: hasGrade ? input.grade : null,
        score: hasGrade && input.score !== null ? Math.round(input.score) : null,
        updated_at: input.now.toISOString(),
      })
      .eq("creator_id", creatorId)
      .eq("status", "listed"),
    "refresh ranking entry",
  );
}

/** The entries this customer listed. */
export async function listMyRankings(actor: Actor): Promise<MyRankingEntry[]> {
  const rows = unwrapRows(
    await svc()
      .from("ranking_entries")
      .select("status, grade, score, opted_in_at, updated_at, creators!inner(handle)")
      .eq("submitted_by", actor.userId)
      .order("updated_at", { ascending: false })
      .limit(MAX_PAGE),
    "list own ranking entries",
  );
  return rows.map((r) => ({
    handle: r.creators.handle,
    status: r.status === "listed" ? "listed" : "removed",
    grade: toGrade(r.grade),
    score: toScore(r.score),
    optedInAt: r.opted_in_at,
    updatedAt: r.updated_at,
  }));
}

/**
 * Take an account out of the rankings. Only the customer who listed it can; for anyone else the
 * entry behaves as if it did not exist.
 */
export async function leaveRankings(actor: Actor, handle: string, opts: { now?: Date } = {}): Promise<{ handle: string; removed: true }> {
  const h = parseHandle(handle);
  if (!h) throw new ResearchError("invalid_input", "Enter an X handle such as @name.");
  const now = opts.now ?? new Date();
  const creator = unwrapRows(await svc().from("creators").select("id, handle").eq("platform", "x").eq("handle_lower", h).limit(1), "find creator")[0];
  const notListed = new ResearchError("not_found", `@${h} isn't in the rankings from your account.`);
  if (!creator) throw notListed;
  const updated = unwrapRows(
    await svc()
      .from("ranking_entries")
      .update({ status: "removed", updated_at: now.toISOString() })
      .eq("creator_id", creator.id)
      .eq("submitted_by", actor.userId)
      .eq("status", "listed")
      .select("creator_id"),
    "leave rankings",
  );
  if (updated.length === 0) throw notListed;
  await audit(actor.userId, "rankings.leave", creator.id);
  return { handle: creator.handle, removed: true };
}
