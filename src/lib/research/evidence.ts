import "server-only";
import { assessPosts, toEvidenceItem } from "@/lib/corpus/assess";
import { getAnalyses, getPosts, recallTopicPosts } from "@/lib/corpus/posts";
import type { LibraryPost, PostAnalysis } from "@/lib/corpus/types";
import { isProvenExample } from "@/lib/intel/qualify";
import { evidenceWeight, tallyEvidence, type EvidenceTally, type Rankable } from "@/lib/intel/select";
import type { Assessment, Classification } from "@/lib/intel/types";
import type { Policy } from "@/lib/settings/policy";
import { svc, unwrapRows } from "@/lib/supabase/service";
import { loadRunPosts, type RunPost } from "./runs";
import type { EvidenceItem } from "./types";

/**
 * Evidence — the one way stored posts become material for a report, an answer, a finding or a
 * creator report. Customer research and background research both read evidence through this
 * module, so both present the same posts with the same class, the same numbers and the same
 * caveats.
 *
 * A post is evidence only when it is active, has been assessed by the shared qualification
 * engine, and was not classed "unqualified". Everything else is invisible here.
 */

export type AssessedPost = LibraryPost & { assessment: Assessment; classification: Classification };

export type EvidenceRow = Rankable & {
  post: AssessedPost;
  /** The research run's own judgement of this post, when the evidence was loaded from a run. */
  judged: RunPost | null;
};

/** How a report may use a post. Only a proven example is ever presented as proof of what works. */
export function evidenceRole(assessment: Pick<Assessment, "classification" | "flags">): EvidenceItem["role"] {
  if (isProvenExample(assessment)) return "example";
  if (assessment.classification === "emerging") return "emerging";
  // Ordinary discussion, and strong-reach posts that are simply normal for a large account.
  return "discussion";
}

function isAssessed(post: LibraryPost): post is AssessedPost {
  return post.assessment !== null && post.classification !== null;
}

/** Turn a stored post into an evidence row; null when it may not be used as evidence. */
export function toEvidenceRow(post: LibraryPost, relevance: number | null, judged: RunPost | null = null): EvidenceRow | null {
  if (!isAssessed(post)) return null;
  if (post.assessment.classification === "unqualified") return null;
  return { id: post.id, creatorKey: post.creatorId, assessment: post.assessment, relevance, post, judged };
}

/**
 * The posts a research run judged on-topic and worth keeping, with their current library data.
 * Posts the run rejected (off-topic, negligible reach, no text) are left out, as are posts that
 * have since been removed or set aside.
 */
export async function loadRunEvidence(runId: string, opts: { minRelevance: number }): Promise<EvidenceRow[]> {
  const judged = (await loadRunPosts(runId)).filter((r) => r.role !== "rejected" && r.role !== null && r.relevance !== null && r.relevance >= opts.minRelevance);
  if (judged.length === 0) return [];
  const posts = await getPosts(judged.map((r) => r.postId));
  const byId = new Map(posts.map((p) => [p.id, p]));
  const rows: EvidenceRow[] = [];
  for (const j of judged) {
    const post = byId.get(j.postId);
    if (!post) continue;
    const row = toEvidenceRow(post, j.relevance, j);
    if (row) rows.push(row);
  }
  return rows;
}

export type TopicEvidenceOptions = {
  /** Only posts published at or after this moment. */
  since: Date;
  minRelevance: number;
  /** How many stored posts to consider (strongest first). */
  limit: number;
  /** Keep only these classes (applied after measuring). */
  classes?: readonly Classification[];
  /** The live operator rules: posts are measured again so every reader sees current classes. */
  policy: Policy;
  now: Date;
};

/**
 * What the shared library holds on a topic, measured now with the live rules.
 * This is the evidence pool background lenses read — it includes posts first found by any
 * earlier research on the topic, not just the latest sweep.
 */
export async function loadTopicEvidence(topicId: string, opts: TopicEvidenceOptions): Promise<EvidenceRow[]> {
  const recalled = await recallTopicPosts(topicId, { since: opts.since, minRelevance: opts.minRelevance, limit: opts.limit });
  if (recalled.length === 0) return [];
  const ids = recalled.map((p) => p.id);

  const [assessments, relevance] = await Promise.all([assessPosts(ids, { topicId, policy: opts.policy, now: opts.now }), topicRelevance(topicId, ids)]);

  const allowed = opts.classes ? new Set(opts.classes) : null;
  const rows: EvidenceRow[] = [];
  for (const post of recalled) {
    const assessment = assessments.get(post.id);
    if (!assessment) continue;
    if (allowed && !allowed.has(assessment.classification)) continue;
    const current: LibraryPost = { ...post, assessment, classification: assessment.classification, score: assessment.score, assessedAt: opts.now };
    const row = toEvidenceRow(current, relevance.get(post.id) ?? null);
    if (row) rows.push(row);
  }
  return rows;
}

async function topicRelevance(topicId: string, postIds: readonly string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (let i = 0; i < postIds.length; i += 100) {
    const rows = unwrapRows(
      await svc()
        .from("post_topics")
        .select("post_id, relevance")
        .eq("topic_id", topicId)
        .in("post_id", postIds.slice(i, i + 100)),
      "load topic relevance",
    );
    for (const r of rows) if (typeof r.relevance === "number") out.set(r.post_id, r.relevance);
  }
  return out;
}

export type EvidenceSummary = {
  tally: EvidenceTally;
  /** Distinct creators behind proven and emerging posts. */
  signalCreators: number;
  /** Distinct creators behind ordinary on-topic discussion. */
  discussionCreators: number;
  creators: number;
};

/** Counts the adaptive engine and the report's confidence are decided from. */
export function summarizeEvidence(rows: readonly EvidenceRow[]): EvidenceSummary {
  const signal = new Set<string>();
  const discussion = new Set<string>();
  const all = new Set<string>();
  for (const r of rows) {
    all.add(r.creatorKey);
    if (isProvenExample(r.assessment) || r.assessment.classification === "emerging") signal.add(r.creatorKey);
    else if (r.assessment.classification === "discussion") discussion.add(r.creatorKey);
  }
  return { tally: tallyEvidence(rows), signalCreators: signal.size, discussionCreators: discussion.size, creators: all.size };
}

export type EvidenceMix = {
  /** Proven examples (breakouts and qualifying high performers). */
  examples: number;
  /** Early signals. */
  emerging: number;
  /** Context: on-topic discussion and strong-reach posts that are normal for their account. */
  context: number;
  /** No creator supplies more than this many posts across the whole selection. */
  maxPerCreator: number;
};

/**
 * Choose the posts to put in front of a writer and a reader: proven examples first, then early
 * signals, then context — strongest and most on-topic first within each group, and never more
 * than `maxPerCreator` from one creator overall.
 */
export function pickEvidence(rows: readonly EvidenceRow[], mix: EvidenceMix): EvidenceRow[] {
  const byWeight = [...rows].sort((a, b) => evidenceWeight(b) - evidenceWeight(a) || a.id.localeCompare(b.id));
  const groups: { role: EvidenceItem["role"]; limit: number }[] = [
    { role: "example", limit: mix.examples },
    { role: "emerging", limit: mix.emerging },
    { role: "discussion", limit: mix.context },
  ];
  const used = new Map<string, number>();
  const out: EvidenceRow[] = [];
  for (const group of groups) {
    let taken = 0;
    for (const row of byWeight) {
      if (taken >= group.limit) break;
      if (evidenceRole(row.assessment) !== group.role) continue;
      const count = used.get(row.creatorKey) ?? 0;
      if (count >= mix.maxPerCreator) continue;
      used.set(row.creatorKey, count + 1);
      out.push(row);
      taken++;
    }
  }
  return out;
}

/**
 * Freeze rows into the snapshots stored with a report or a finding, aliased P1…Pn in the order
 * given. With `analyses`, each snapshot carries the stored reading of how the post is built.
 */
export function toEvidenceItems(rows: readonly EvidenceRow[], opts: { analyses?: Map<string, PostAnalysis>; firstAlias?: number } = {}): EvidenceItem[] {
  const first = opts.firstAlias ?? 1;
  return rows.map((row, index) =>
    toEvidenceItem(row.post, {
      alias: `P${first + index}`,
      relevance: row.relevance,
      role: evidenceRole(row.assessment),
      analysis: opts.analyses?.get(row.post.id) ?? null,
    }),
  );
}

/** As `toEvidenceItems`, loading the stored post analyses first. */
export async function buildEvidenceItems(rows: readonly EvidenceRow[], opts: { firstAlias?: number } = {}): Promise<EvidenceItem[]> {
  const analyses = rows.length > 0 ? await getAnalyses(rows.map((r) => r.post.id)) : new Map<string, PostAnalysis>();
  return toEvidenceItems(rows, { analyses, firstAlias: opts.firstAlias });
}

/** Keep only the snapshots a piece of writing actually references, preserving their aliases. */
export function referencedEvidence(evidence: readonly EvidenceItem[], aliases: Iterable<string>): EvidenceItem[] {
  const wanted = new Set(aliases);
  return evidence.filter((e) => wanted.has(e.alias));
}

/** Every "[P3]"-style reference in a text, in order of first appearance. */
export function findReferences(text: string | null | undefined): string[] {
  if (!text) return [];
  const seen = new Set<string>();
  for (const m of text.matchAll(/\bP(\d{1,3})\b/g)) seen.add(`P${Number(m[1])}`);
  return [...seen];
}
