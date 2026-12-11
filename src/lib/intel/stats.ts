/** Small, dependency-free statistics helpers used by the qualification engine. */

export function quantile(values: number[], q: number): number | null {
  const xs = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (xs.length === 0) return null;
  if (xs.length === 1) return xs[0];
  const pos = (xs.length - 1) * Math.min(Math.max(q, 0), 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return xs[lo] + (xs[hi] - xs[lo]) * (pos - lo);
}

export function median(values: number[]): number | null {
  return quantile(values, 0.5);
}

/** Median absolute deviation (unscaled). */
export function mad(values: number[]): number | null {
  const m = median(values);
  if (m === null) return null;
  return median(values.map((v) => Math.abs(v - m)));
}

export function sumKnown(values: Array<number | null | undefined>): number | null {
  let total = 0;
  let seen = false;
  for (const v of values) {
    if (typeof v === "number" && Number.isFinite(v)) {
      total += v;
      seen = true;
    }
  }
  return seen ? total : null;
}

export function clamp(v: number, min: number, max: number): number {
  return Math.min(Math.max(v, min), max);
}

export function log10p(v: number): number {
  return Math.log10(Math.max(v, 0) + 1);
}

export function round(v: number, digits = 2): number {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

/** 1234 → "1.2K", 1250000 → "1.3M". Used in customer-facing evidence sentences. */
export function compactNumber(v: number): string {
  const abs = Math.abs(v);
  if (abs >= 1_000_000_000) return `${trim(v / 1_000_000_000)}B`;
  if (abs >= 1_000_000) return `${trim(v / 1_000_000)}M`;
  if (abs >= 10_000) return `${Math.round(v / 1000)}K`;
  if (abs >= 1000) return `${trim(v / 1000)}K`;
  return String(Math.round(v));
}

function trim(v: number): string {
  const s = v.toFixed(1);
  return s.endsWith(".0") ? s.slice(0, -2) : s;
}

/** 3.04 → "3×", 12.6 → "13×", 2.4 → "2.4×" */
export function formatRatio(r: number): string {
  if (r >= 10) return `${Math.round(r)}×`;
  const s = r.toFixed(1);
  return `${s.endsWith(".0") ? s.slice(0, -2) : s}×`;
}
