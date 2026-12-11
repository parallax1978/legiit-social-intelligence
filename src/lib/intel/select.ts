/**
 * Choosing which posts to feature. Keeps any one creator from dominating,
 * and keeps the classes in their proper order.
 */
import type { Assessment, Classification } from "./types";
import { isProvenExample } from "./qualify";

export type Rankable = {
  /** Stable id of the post. */
  id: string;
  /** Stable key of the creator (lower-cased handle or creator id). */
  creatorKey: string;
  assessment: Pick<Assessment, "classification" | "score" | "flags">;
  /** Topical relevance for the question at hand (0–1), if scored. */
  relevance: number | null;
};

export type RankOptions = {
  maxPerCreator: number;
  limit?: number;
  /** Restrict to these classes. */
  classes?: readonly Classification[];
  /** Only posts that may be presented as proof of what works. */
  provenOnly?: boolean;
};

/** Performance score weighted by how squarely the post is on topic. */
export function evidenceWeight(item: Rankable): number {
  const rel = item.relevance === null ? 0.7 : Math.min(Math.max(item.relevance, 0), 1);
  return item.assessment.score * (0.5 + 0.5 * rel);
}

export function rankEvidence<T extends Rankable>(items: readonly T[], opts: RankOptions): T[] {
  const allowed = opts.classes ? new Set(opts.classes) : null;
  const pool = items.filter((i) => {
    if (allowed && !allowed.has(i.assessment.classification)) return false;
    if (opts.provenOnly && !isProvenExample(i.assessment)) return false;
    return true;
  });
  const sorted = [...pool].sort((a, b) => evidenceWeight(b) - evidenceWeight(a) || a.id.localeCompare(b.id));

  const perCreator = new Map<string, number>();
  const out: T[] = [];
  for (const item of sorted) {
    const used = perCreator.get(item.creatorKey) ?? 0;
    if (used >= opts.maxPerCreator) continue;
    perCreator.set(item.creatorKey, used + 1);
    out.push(item);
    if (opts.limit && out.length >= opts.limit) break;
  }
  return out;
}

export function independentCreators(items: readonly Rankable[]): number {
  return new Set(items.map((i) => i.creatorKey)).size;
}

export type EvidenceTally = {
  total: number;
  byClass: Record<Classification, number>;
  /** Posts that may be presented as proof of what works. */
  proven: number;
  provenCreators: number;
  /** Posts with meaningful reach whose creator has no reliable history yet. */
  awaitingBaseline: number;
};

export function tallyEvidence(items: readonly Rankable[]): EvidenceTally {
  const byClass: Record<Classification, number> = {
    verified_outlier: 0,
    high_performer: 0,
    emerging: 0,
    discussion: 0,
    unqualified: 0,
  };
  const provenCreators = new Set<string>();
  let proven = 0;
  let awaitingBaseline = 0;
  for (const i of items) {
    byClass[i.assessment.classification]++;
    if (isProvenExample(i.assessment)) {
      proven++;
      provenCreators.add(i.creatorKey);
    }
    if (i.assessment.flags.needsBaseline) awaitingBaseline++;
  }
  return { total: items.length, byClass, proven, provenCreators: provenCreators.size, awaitingBaseline };
}
