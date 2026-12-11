import "server-only";
import { LENS_WINDOW_DAYS } from "@/lib/agents/lens-map";
import { getCreators, getLatestBaselines } from "@/lib/corpus";
import type { FindingDraft } from "@/lib/feed/store";
import { addStatsSupport, type FigureSupport } from "@/lib/research/figures";
import { toEvidenceItems, type EvidenceRow } from "@/lib/research/evidence";
import type { EvidenceItem } from "@/lib/research/types";
import { svc, unwrapRows } from "@/lib/supabase/service";
import {
  FINDING_EVIDENCE_MAX,
  assembleDraft,
  callLens,
  chooseCited,
  creatorLevel,
  creatorsGate,
  currentFindings,
  emptyOutcome,
  guardSummary,
  guardText,
  guardTitle,
  loadLensEvidence,
  makeGuard,
  selectCreators,
  titlesContext,
  type CreatorPick,
  type LensContext,
  type LensOutcome,
} from "./shared";

/**
 * Creator Profiler: creators worth watching on this subject. Code picks them (a Breakout, or two
 * proven posts that are not normal for the account; never a large account with ordinary results)
 * and measures their numbers from the library; the model only writes why they are worth watching.
 */

const POSTS_PER_CREATOR = 3;
const DAY_MS = 86_400_000;

export type CreatorStats = { breakouts: number; posts_measured: number; median_views: number | null; best_views: number | null };

/** Measured views of each creator's on-topic posts in the window: how many, and the best. */
async function measuredPosts(ctx: LensContext, creatorIds: string[]): Promise<Map<string, { measured: number; best: number | null }>> {
  const out = new Map<string, { measured: number; best: number | null }>();
  if (creatorIds.length === 0) return out;
  const since = new Date(ctx.now.getTime() - LENS_WINDOW_DAYS.creators * DAY_MS).toISOString();
  const rows = unwrapRows(
    await svc()
      .from("posts")
      .select("id, creator_id, views, post_topics!inner(topic_id, relevance)")
      .in("creator_id", creatorIds)
      .eq("post_topics.topic_id", ctx.topic.id)
      .gte("post_topics.relevance", ctx.policy.sources.minRelevance)
      .eq("status", "active")
      .gte("posted_at", since)
      .not("views", "is", null)
      .limit(2000),
    "measure creator posts",
  );
  for (const row of rows) {
    if (typeof row.views !== "number") continue;
    const entry = out.get(row.creator_id) ?? { measured: 0, best: null };
    entry.measured++;
    entry.best = entry.best === null ? row.views : Math.max(entry.best, row.views);
    out.set(row.creator_id, entry);
  }
  return out;
}

/** The measured facts stored with a creator finding. Pure. */
export function creatorStats(pick: Pick<CreatorPick, "breakouts" | "rows">, measured: { measured: number; best: number | null } | undefined, medianViews: number | null): CreatorStats {
  const seen = pick.rows.map((r) => r.post.metrics.views).filter((v): v is number => typeof v === "number");
  const bestSeen = seen.length > 0 ? Math.max(...seen) : null;
  const best = measured?.best ?? null;
  return {
    breakouts: pick.breakouts,
    posts_measured: Math.max(measured?.measured ?? 0, seen.length),
    median_views: medianViews,
    best_views: best === null ? bestSeen : bestSeen === null ? best : Math.max(best, bestSeen),
  };
}

/** Code-written title: who, and what the library measured. */
export function creatorTitle(handle: string, stats: Pick<CreatorStats, "breakouts">, strong: number, topicName: string): string {
  const what =
    stats.breakouts > 0 ? `${stats.breakouts} breakout ${stats.breakouts === 1 ? "post" : "posts"}` : `${strong} strong ${strong === 1 ? "post" : "posts"}`;
  return `@${handle} — ${what} on ${topicName}`;
}

function supportFor(stats: CreatorStats): (support: FigureSupport) => FigureSupport {
  return (support) => addStatsSupport(support, stats);
}

export async function analyse(ctx: LensContext): Promise<LensOutcome> {
  const rows = await loadLensEvidence(ctx, "creators");
  const picks = selectCreators(rows, ctx.policy);
  const gate = creatorsGate(picks);
  if (!gate.ok) return emptyOutcome(rows.length, gate.note);

  const creatorIds = picks.map((p) => p.creatorKey);
  const [profiles, baselines, measured, current] = await Promise.all([
    getCreators(creatorIds),
    getLatestBaselines(creatorIds),
    measuredPosts(ctx, creatorIds),
    currentFindings(ctx, ["creator_to_watch"]),
  ]);
  const profileById = new Map(profiles.map((p) => [p.id, p]));

  const chosenRows: EvidenceRow[] = picks.flatMap((p) => p.rows.slice(0, POSTS_PER_CREATOR));
  const items = toEvidenceItems(chosenRows);
  const itemsByCreator = new Map<string, EvidenceItem[]>();
  chosenRows.forEach((row, index) => {
    const list = itemsByCreator.get(row.creatorKey) ?? [];
    list.push(items[index]);
    itemsByCreator.set(row.creatorKey, list);
  });

  const { draft, costUsd } = await callLens(ctx, "creators", items, { context: titlesContext(current.map((f) => f.title)), max: picks.length });
  if (draft.lens !== "creators") return emptyOutcome(rows.length, "The analysis came back in an unexpected shape.", costUsd);
  const whyByHandle = new Map<string, { why: string; evidence: string[] }>();
  for (const entry of draft.creators) {
    const key = entry.handle.replace(/^@/, "").trim().toLowerCase();
    if (key && !whyByHandle.has(key)) whyByHandle.set(key, { why: entry.why, evidence: entry.evidence });
  }

  const drafts: FindingDraft[] = [];
  let unworded = 0;
  for (const pick of picks) {
    const own = itemsByCreator.get(pick.creatorKey) ?? [];
    const written = whyByHandle.get(pick.handle.toLowerCase());
    if (own.length === 0 || !written) {
      unworded++;
      continue;
    }
    // The evidence is the creator's own proven posts; the model's references only choose among them.
    const cited = chooseCited(own, written.evidence);
    const evidence = (cited.length > 0 ? cited : own).slice(0, FINDING_EVIDENCE_MAX);
    const profile = profileById.get(pick.creatorKey);
    const baseline = baselines.get(pick.creatorKey)?.baseline ?? null;
    const medianViews = baseline && baseline.reliability !== "insufficient" ? baseline.medianViews : null;
    const stats = creatorStats(pick, measured.get(pick.creatorKey), medianViews);
    const guard = makeGuard(evidence, ctx.topic, supportFor(stats));
    const handle = profile?.handle ?? pick.handle;
    const title = guardTitle(creatorTitle(handle, stats, pick.strong, ctx.topic.name), guard, { keepHandles: true });
    const built = assembleDraft({
      kind: "creator_to_watch",
      lens: "creators",
      topicId: ctx.topic.id,
      runId: ctx.runId,
      now: ctx.now,
      title,
      summary: guardSummary(written.why, guard),
      body: {
        kind: "creator_to_watch",
        handle,
        display_name: profile?.displayName ?? evidence[0]?.display_name ?? null,
        followers: profile?.followers ?? evidence[0]?.followers ?? null,
        why: guardText(written.why, guard),
        stats,
        evidence,
      },
      level: creatorLevel(pick.reliableBreakouts),
      noveltyKey: handle.toLowerCase(),
    });
    if (built) drafts.push(built);
  }
  return {
    drafts,
    evidenceCount: rows.length,
    costUsd,
    note: unworded > 0 ? `${unworded} ${unworded === 1 ? "creator was" : "creators were"} left without a usable write-up.` : null,
  };
}
