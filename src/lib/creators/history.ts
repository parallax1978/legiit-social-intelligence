import "server-only";
import type { Actor } from "@/lib/auth/actor";
import { followerHistory } from "@/lib/corpus";
import { unwrapRows, svc } from "@/lib/supabase/service";
import { handleLikePattern, parseHandle } from "./handles";
import { parseCreatorReport, type CreatorHistoryView, type CreatorReport } from "./types";

/**
 * One handle over time, as seen through the customer's own reports.
 *
 * Only the customer's own complete reports are used (another customer's interest in the same
 * account is private to them). Follower counts come from real, timestamped observations and are
 * never filled in between them. A difference is shown only where both reports measured the value.
 */

const DAY_MS = 86_400_000;
const MAX_REPORTS = 100;

type HistoryReport = CreatorHistoryView["reports"][number];

function roundTo(value: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

function difference(from: number | null, to: number | null, digits = 0): number | null {
  return from === null || to === null ? null : roundTo(to - from, digits);
}

function summarize(id: string, report: CreatorReport): HistoryReport {
  const s = report.stats;
  return {
    reportId: id,
    date: report.generated_at,
    grade: report.grade,
    score: report.score,
    stats: {
      postsMeasured: s.posts_measured,
      medianViews: s.median_views,
      bestViews: s.best_views,
      medianEngagementRate: s.median_engagement_rate,
      postsPerWeek: s.posts_per_week,
      breakouts: s.breakout_count,
      followers: s.follower_count,
    },
  };
}

/** Empty (no reports, no follower points) when the customer has no complete report on the handle. */
export async function getCreatorHistory(actor: Actor, handle: string): Promise<CreatorHistoryView> {
  const h = parseHandle(handle);
  const empty: CreatorHistoryView = { handle: h ?? "", reports: [], followers: [], changes: [] };
  if (!h) return empty;

  const rows = unwrapRows(
    await actor.db
      .from("creator_reports")
      .select("id, creator_id, report, completed_at")
      .eq("requested_by", actor.userId)
      .ilike("handle", handleLikePattern(h))
      .eq("status", "complete")
      .order("completed_at", { ascending: true })
      .limit(MAX_REPORTS),
    "load own creator reports",
  );

  // A reused report is a copy of the same measurement: show each measurement once.
  const seen = new Set<string>();
  const reports: HistoryReport[] = [];
  let creatorId: string | null = null;
  for (const row of rows) {
    const report = parseCreatorReport(row.report);
    if (!report) continue;
    if (seen.has(report.generated_at)) continue;
    seen.add(report.generated_at);
    reports.push(summarize(row.id, report));
    creatorId = row.creator_id ?? creatorId;
  }
  reports.sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
  if (reports.length === 0) return empty;

  // Follower counts of an account the customer has reports on (public observations, oldest first).
  const creatorRow = creatorId
    ? null
    : unwrapRows(await svc().from("creators").select("id").eq("platform", "x").eq("handle_lower", h).limit(1), "find creator")[0] ?? null;
  const id = creatorId ?? creatorRow?.id ?? null;
  const followers = id ? (await followerHistory(id)).map((p) => ({ observedAt: p.observedAt.toISOString(), followers: p.followers })) : [];

  const changes: CreatorHistoryView["changes"] = [];
  for (let i = 1; i < reports.length; i++) {
    const from = reports[i - 1];
    const to = reports[i];
    changes.push({
      fromReportId: from.reportId,
      toReportId: to.reportId,
      days: roundTo((Date.parse(to.date) - Date.parse(from.date)) / DAY_MS, 1),
      score: difference(from.score, to.score),
      medianViews: difference(from.stats.medianViews, to.stats.medianViews),
      followers: difference(from.stats.followers, to.stats.followers),
      postsPerWeek: difference(from.stats.postsPerWeek, to.stats.postsPerWeek, 1),
      breakouts: from.stats.postsMeasured > 0 && to.stats.postsMeasured > 0 ? to.stats.breakouts - from.stats.breakouts : null,
    });
  }
  return { handle: h, reports, followers, changes };
}
