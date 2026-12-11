import "server-only";
import { z } from "zod";
import { getLatestBaseline, listCreatorPosts } from "@/lib/corpus";
import { creatorIsSubstantial } from "@/lib/feed/substance";
import { buildEvidenceItems, evidenceRole, pickEvidence, toEvidenceRow, type EvidenceRow } from "@/lib/research/evidence";
import { svc, unwrap, unwrapRows } from "@/lib/supabase/service";
import { parseHandle, profileLink } from "./handles";
import { handlesUnderRemoval, isUnderRemoval, rankingPosition } from "./rankings";
import { parsePublicGradeSummary, type PublicCreatorList, type PublicCreatorListItem, type PublicCreatorView } from "./types";

/**
 * Public creator pages. A page exists only for an active account the library marks as public
 * (`is_public`, maintained by housekeeping) that has real substance behind it: a completed report,
 * a usable picture of the account's usual results, and enough measured posts. An account someone
 * asked to remove never has a page. Nothing here says who requested a report or listed a ranking.
 */

const DAY_MS = 86_400_000;
/** Proven examples are looked for among the account's posts of this period. */
const EXAMPLE_LOOKBACK_DAYS = 180;
const EXAMPLE_POSTS = 200;
const MAX_EXAMPLES = 8;
const MAX_PAGE = 500;

export async function getPublicCreator(handle: string, opts: { now?: Date } = {}): Promise<PublicCreatorView | null> {
  const h = parseHandle(handle);
  if (!h) return null;
  const now = opts.now ?? new Date();

  const creator = unwrapRows(
    await svc()
      .from("creators")
      .select("id, handle, display_name, bio, followers, followers_observed_at, status, is_public, grade")
      .eq("platform", "x")
      .eq("handle_lower", h)
      .limit(1),
    "load public creator",
  )[0];
  if (!creator || creator.status !== "active" || !creator.is_public) return null;
  if (await isUnderRemoval(h)) return null;

  const [reports, measured, baseline] = await Promise.all([
    svc().from("creator_reports").select("id", { count: "exact", head: true }).eq("creator_id", creator.id).eq("status", "complete"),
    svc().from("posts").select("id", { count: "exact", head: true }).eq("creator_id", creator.id).eq("status", "active").not("views", "is", null),
    getLatestBaseline(creator.id),
  ]);
  unwrap(reports, "count creator reports");
  unwrap(measured, "count measured posts");
  const substantial = creatorIsSubstantial({
    status: creator.status,
    hasCompletedReport: (reports.count ?? 0) > 0,
    baselineReliability: baseline?.baseline.reliability ?? null,
    measuredPosts: measured.count ?? 0,
  });
  if (!substantial) return null;

  // Proven examples only, from the stored assessments of the account's own posts.
  const posts = await listCreatorPosts(creator.id, { since: new Date(now.getTime() - EXAMPLE_LOOKBACK_DAYS * DAY_MS), limit: EXAMPLE_POSTS });
  const proven = posts
    .map((p) => toEvidenceRow(p, null))
    .filter((r): r is EvidenceRow => r !== null && evidenceRole(r.assessment) === "example");
  const examples = await buildEvidenceItems(pickEvidence(proven, { examples: MAX_EXAMPLES, emerging: 0, context: 0, maxPerCreator: MAX_EXAMPLES }));

  const b = baseline?.baseline ?? null;
  return {
    handle: creator.handle,
    displayName: creator.display_name,
    bio: creator.bio,
    followers: typeof creator.followers === "number" && creator.followers >= 0 ? creator.followers : null,
    followersObservedAt: creator.followers === null ? null : creator.followers_observed_at,
    url: profileLink(creator.handle),
    grade: parsePublicGradeSummary(creator.grade),
    usual: b
      ? {
          medianViews: b.medianViews,
          p25Views: b.p25Views,
          p75Views: b.p75Views,
          medianEngagementRate: b.medianEngagementRate,
          postsPerWeek: b.postsPerWeek,
          sampleSize: b.sampleSize,
          windowDays: b.windowDays,
          reliability: b.reliability,
          computedAt: b.computedAt.toISOString(),
        }
      : null,
    examples,
    ranking: await rankingPosition(creator.id),
  };
}

const CursorSchema = z.string().regex(/^[a-z0-9_]{1,15}$/);

/**
 * Accounts with a public page, by handle (for the sitemap). Housekeeping keeps `is_public` in line
 * with the substance rules; accounts under a removal request are left out here as well.
 */
export async function listPublicCreators(opts: { limit?: number; cursor?: string | null } = {}): Promise<PublicCreatorList> {
  const n = typeof opts.limit === "number" && Number.isFinite(opts.limit) ? Math.floor(opts.limit) : 200;
  const limit = Math.min(Math.max(n, 1), MAX_PAGE);
  const after = CursorSchema.safeParse(opts.cursor);

  let query = svc()
    .from("creators")
    .select("handle, handle_lower, display_name, grade, grade_updated_at, updated_at")
    .eq("platform", "x")
    .eq("status", "active")
    .eq("is_public", true);
  if (after.success) query = query.gt("handle_lower", after.data);
  const rows = unwrapRows(await query.order("handle_lower", { ascending: true }).limit(limit + 1), "list public creators");

  const page = rows.slice(0, limit);
  const blocked = await handlesUnderRemoval(page.map((r) => r.handle));
  const items: PublicCreatorListItem[] = page
    .filter((r) => !blocked.has(r.handle.toLowerCase()))
    .map((r) => ({
      handle: r.handle,
      displayName: r.display_name,
      grade: parsePublicGradeSummary(r.grade)?.grade ?? null,
      updatedAt: r.grade_updated_at ?? r.updated_at,
    }));
  const last = page[page.length - 1];
  return { items, nextCursor: rows.length > limit && last?.handle_lower ? last.handle_lower : null };
}
