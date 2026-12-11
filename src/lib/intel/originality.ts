/**
 * Originality guard for generated content.
 * Research posts are evidence and inspiration; generated drafts must not reuse their wording.
 * Pure and deterministic.
 */

export type OriginalityRules = {
  /** A run of this many consecutive words shared with a source is treated as copying. */
  maxSharedRun: number;
  /** Share of the draft's 4-word sequences that also appear in one source (0–1). */
  maxOverlap: number;
};

export const DEFAULT_ORIGINALITY: OriginalityRules = { maxSharedRun: 8, maxOverlap: 0.35 };

export type OriginalityResult = {
  original: boolean;
  /** Longest run of consecutive words shared with any single source. */
  longestSharedRun: number;
  /** Highest share of the draft's 4-word sequences found in any single source. */
  overlap: number;
  /** Index of the closest source, or null when there is no overlap at all. */
  closestSource: number | null;
};

export function words(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[^\p{L}\p{N}'\s]/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
}

function shingles(tokens: string[], size: number): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i + size <= tokens.length; i++) out.add(tokens.slice(i, i + size).join(" "));
  return out;
}

/** Length of the longest common run of consecutive words. O(n·m) with a rolling row. */
export function longestSharedRun(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  let prev = new Uint16Array(b.length + 1);
  let best = 0;
  for (let i = 1; i <= a.length; i++) {
    const row = new Uint16Array(b.length + 1);
    for (let j = 1; j <= b.length; j++) {
      if (a[i - 1] === b[j - 1]) {
        row[j] = prev[j - 1] + 1;
        if (row[j] > best) best = row[j];
      }
    }
    prev = row;
  }
  return best;
}

export function checkOriginality(draft: string, sources: readonly string[], rules: OriginalityRules = DEFAULT_ORIGINALITY): OriginalityResult {
  const d = words(draft).slice(0, 4000);
  const dShingles = shingles(d, 4);
  let longest = 0;
  let overlap = 0;
  let closest: number | null = null;

  sources.forEach((source, index) => {
    const s = words(source).slice(0, 4000);
    const run = longestSharedRun(d, s);
    let shared = 0;
    if (dShingles.size > 0) {
      const sShingles = shingles(s, 4);
      for (const g of dShingles) if (sShingles.has(g)) shared++;
    }
    const share = dShingles.size > 0 ? shared / dShingles.size : 0;
    if (run > longest || share > overlap) closest = index;
    longest = Math.max(longest, run);
    overlap = Math.max(overlap, share);
  });

  return {
    original: longest < rules.maxSharedRun && overlap <= rules.maxOverlap,
    longestSharedRun: longest,
    overlap: Math.round(overlap * 1000) / 1000,
    closestSource: closest,
  };
}
