/**
 * Arithmetic of the cost dashboard. Measured (provider-reported) and estimated amounts travel
 * side by side in a `Spend` and are never added into one number.
 *
 * Pure: no I/O.
 */
import type { CostLine, DaySpend, Spend, UnitCost } from "./types";

/** provider_calls.cost_usd is numeric(14, 8): keep exactly eight decimals. */
export function round8(n: number): number {
  return Math.round(n * 1e8) / 1e8;
}

export function spend(measured: number, estimated: number): Spend {
  return { measured: round8(measured), estimated: round8(estimated) };
}

export function addSpend(a: Spend, b: Spend): Spend {
  return spend(a.measured + b.measured, a.estimated + b.estimated);
}

export function sumSpend(list: readonly Spend[]): Spend {
  return list.reduce<Spend>((acc, s) => addSpend(acc, s), { measured: 0, estimated: 0 });
}

export function scaleSpend(s: Spend, factor: number): Spend {
  return spend(s.measured * factor, s.estimated * factor);
}

export function isZeroSpend(s: Spend): boolean {
  return s.measured === 0 && s.estimated === 0;
}

/** Spend per produced unit, null when nothing was produced. */
export function perUnit(total: Spend, count: number): UnitCost {
  return { spend: total, count, perUnit: count > 0 ? spend(total.measured / count, total.estimated / count) : null };
}

/** A share in [0, 1], or null when there is nothing to divide by. */
export function rate(part: number, whole: number): number | null {
  return whole > 0 ? part / whole : null;
}

/* ------------------------------------------------------------------------------------------------
 * Rows returned by intel.cost_breakdown
 * ---------------------------------------------------------------------------------------------- */

export type RawBreakdownRow = {
  bucket: string;
  calls: number | string;
  failed_calls: number | string;
  cost_usd: number | string;
  measured_cost_usd: number | string;
  estimated_cost_usd: number | string;
  failed_cost_usd: number | string;
  search_calls: number | string;
  posts_fetched: number | string;
  new_posts: number | string;
  duplicate_posts: number | string;
  new_creators: number | string;
};

export type BreakdownRow = {
  bucket: string;
  calls: number;
  failedCalls: number;
  spend: Spend;
  searchCalls: number;
  postsFetched: number;
  newPosts: number;
  duplicatePosts: number;
  newCreators: number;
};

const num = (v: number | string | null | undefined): number => {
  const n = typeof v === "number" ? v : Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};

export function toBreakdownRow(raw: RawBreakdownRow): BreakdownRow {
  return {
    bucket: raw.bucket,
    calls: num(raw.calls),
    failedCalls: num(raw.failed_calls),
    spend: spend(num(raw.measured_cost_usd), num(raw.estimated_cost_usd)),
    searchCalls: num(raw.search_calls),
    postsFetched: num(raw.posts_fetched),
    newPosts: num(raw.new_posts),
    duplicatePosts: num(raw.duplicate_posts),
    newCreators: num(raw.new_creators),
  };
}

/** Sum a set of rows into one (bucket name given). */
export function mergeRows(bucket: string, rows: readonly BreakdownRow[]): BreakdownRow {
  return rows.reduce<BreakdownRow>(
    (acc, r) => ({
      bucket,
      calls: acc.calls + r.calls,
      failedCalls: acc.failedCalls + r.failedCalls,
      spend: addSpend(acc.spend, r.spend),
      searchCalls: acc.searchCalls + r.searchCalls,
      postsFetched: acc.postsFetched + r.postsFetched,
      newPosts: acc.newPosts + r.newPosts,
      duplicatePosts: acc.duplicatePosts + r.duplicatePosts,
      newCreators: acc.newCreators + r.newCreators,
    }),
    { bucket, calls: 0, failedCalls: 0, spend: { measured: 0, estimated: 0 }, searchCalls: 0, postsFetched: 0, newPosts: 0, duplicatePosts: 0, newCreators: 0 },
  );
}

/** Larger spend first (measured, then estimated, then calls), so tables read top-down. */
export function bySpendDesc(a: { spend: Spend; calls: number }, b: { spend: Spend; calls: number }): number {
  return b.spend.measured + b.spend.estimated - (a.spend.measured + a.spend.estimated) || b.calls - a.calls;
}

export function lineFrom(row: BreakdownRow, label: string, note?: string | null): CostLine {
  return { key: row.bucket, label, note: note ?? null, calls: row.calls, failedCalls: row.failedCalls, spend: row.spend };
}

/* ------------------------------------------------------------------------------------------------
 * Who caused the spend
 * ---------------------------------------------------------------------------------------------- */

export type OriginGroup = "customer" | "background" | "system";

export const ORIGIN_GROUP_LABEL: Record<OriginGroup, string> = {
  customer: "Customer research",
  background: "Background agents",
  system: "System",
};

export const ORIGIN_LABEL: Record<string, string> = {
  user: "Customers in the app",
  api: "Customers through the API",
  mcp: "Customers through MCP",
  extension: "Customers through the browser extension",
  agent: "Background agents",
  system: "System tasks",
  admin: "Operator actions",
};

export function originGroup(origin: string): OriginGroup {
  if (origin === "user" || origin === "api" || origin === "mcp" || origin === "extension") return "customer";
  if (origin === "agent") return "background";
  return "system";
}

/** Origins that count as customer research. */
export const CUSTOMER_ORIGINS: readonly string[] = ["user", "api", "mcp", "extension"];

/* ------------------------------------------------------------------------------------------------
 * Calendar (UTC)
 * ---------------------------------------------------------------------------------------------- */

const DAY_MS = 86_400_000;

export function utcDayStart(at: Date): Date {
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));
}

export function utcMonthStart(at: Date): Date {
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1));
}

export function addDays(at: Date, days: number): Date {
  return new Date(at.getTime() + days * DAY_MS);
}

export function dayKey(at: Date): string {
  return at.toISOString().slice(0, 10);
}

/** The reporting window: `windowDays` whole UTC days ending with today (today included). */
export function costWindow(now: Date, windowDays = 30): { from: Date; to: Date; today: Date; days: string[] } {
  const today = utcDayStart(now);
  const from = addDays(today, -(windowDays - 1));
  const to = addDays(today, 1);
  const days: string[] = [];
  for (let i = 0; i < windowDays; i++) days.push(dayKey(addDays(from, i)));
  return { from, to, today, days };
}

/** Fill every day of the window, oldest first; days without calls are zero. */
export function fillDays(days: readonly string[], rows: readonly BreakdownRow[]): DaySpend[] {
  const byDay = new Map(rows.map((r) => [r.bucket, r]));
  return days.map((day) => {
    const r = byDay.get(day);
    return r
      ? { day, calls: r.calls, failedCalls: r.failedCalls, spend: r.spend }
      : { day, calls: 0, failedCalls: 0, spend: { measured: 0, estimated: 0 } };
  });
}

/** Spend over the last `n` days of the series (today included). */
export function lastDays(series: readonly DaySpend[], n: number): Spend {
  return sumSpend(series.slice(Math.max(0, series.length - n)).map((d) => d.spend));
}

/**
 * Next 30 days at the daily average of the last seven complete UTC days (today excluded because
 * it is not over). When the system has been running for fewer than seven days, only the days
 * since the first recorded request count, so a new deployment is not under-projected.
 */
export function projectNext30Days(series: readonly DaySpend[]): { spend: Spend; basisDays: number } {
  const complete = series.slice(0, -1);
  const firstActive = complete.findIndex((d) => d.calls > 0);
  if (firstActive < 0) return { spend: { measured: 0, estimated: 0 }, basisDays: 0 };
  // Quiet days after earlier activity are real days with no spend: they count.
  const basis = complete.slice(Math.max(firstActive, complete.length - 7));
  const total = sumSpend(basis.map((d) => d.spend));
  return { spend: scaleSpend(total, 30 / basis.length), basisDays: basis.length };
}

/* ------------------------------------------------------------------------------------------------
 * Failed calls
 * ---------------------------------------------------------------------------------------------- */

export type FailedCallRow = { cost_usd: number | string | null; cost_source: string; error_code: string | null };

export function summariseFailed(rows: readonly FailedCallRow[]): { calls: number; spend: Spend; unpricedCalls: number; topCodes: { code: string; calls: number }[] } {
  let measured = 0;
  let estimated = 0;
  let unpriced = 0;
  const codes = new Map<string, number>();
  for (const r of rows) {
    const cost = r.cost_usd === null ? null : num(r.cost_usd);
    if (r.cost_source === "provider_reported" && cost !== null) measured += cost;
    else if (r.cost_source === "estimated" && cost !== null) estimated += cost;
    else unpriced += 1;
    const code = r.error_code?.trim() || "unknown";
    codes.set(code, (codes.get(code) ?? 0) + 1);
  }
  const topCodes = [...codes.entries()]
    .map(([code, calls]) => ({ code, calls }))
    .sort((a, b) => b.calls - a.calls || a.code.localeCompare(b.code))
    .slice(0, 8);
  return { calls: rows.length, spend: spend(measured, estimated), unpricedCalls: unpriced, topCodes };
}
