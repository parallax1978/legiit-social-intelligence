import { describe, expect, it } from "vitest";
import {
  addSpend,
  costWindow,
  fillDays,
  lastDays,
  mergeRows,
  originGroup,
  perUnit,
  projectNext30Days,
  rate,
  round8,
  summariseFailed,
  sumSpend,
  toBreakdownRow,
  utcMonthStart,
  type RawBreakdownRow,
} from "@/lib/admin/cost-math";
import type { DaySpend } from "@/lib/admin/types";

function raw(bucket: string, measured: number | string, estimated: number | string, extra: Partial<RawBreakdownRow> = {}): RawBreakdownRow {
  return {
    bucket,
    calls: 1,
    failed_calls: 0,
    cost_usd: Number(measured) + Number(estimated),
    measured_cost_usd: measured,
    estimated_cost_usd: estimated,
    failed_cost_usd: 0,
    search_calls: 0,
    posts_fetched: 0,
    new_posts: 0,
    duplicate_posts: 0,
    new_creators: 0,
    ...extra,
  };
}

describe("spend arithmetic", () => {
  it("keeps reported and estimated amounts apart, to eight decimals", () => {
    const a = { measured: 0.12345678, estimated: 0.00000001 };
    const b = { measured: 0.00000002, estimated: 1.5 };
    expect(addSpend(a, b)).toEqual({ measured: 0.1234568, estimated: 1.50000001 });
    expect(sumSpend([a, b, a])).toEqual({ measured: 0.24691358, estimated: 1.50000002 });
    expect(round8(0.1 + 0.2)).toBe(0.3);
  });

  it("reads rows whose numbers arrive as strings, without mixing the cost columns", () => {
    const row = toBreakdownRow(raw("2091-01-01", "0.25000000", "0.10000000", { calls: "3", failed_calls: "1", new_posts: "7", cost_usd: "999" }));
    expect(row).toMatchObject({ bucket: "2091-01-01", calls: 3, failedCalls: 1, newPosts: 7, spend: { measured: 0.25, estimated: 0.1 } });
    const merged = mergeRows("all", [row, toBreakdownRow(raw("x", 1, 0))]);
    expect(merged.spend).toEqual({ measured: 1.25, estimated: 0.1 });
    expect(merged.calls).toBe(4);
  });

  it("divides by useful results only when there are any", () => {
    expect(perUnit({ measured: 3, estimated: 0.3 }, 3)).toEqual({ spend: { measured: 3, estimated: 0.3 }, count: 3, perUnit: { measured: 1, estimated: 0.1 } });
    expect(perUnit({ measured: 3, estimated: 0 }, 0).perUnit).toBeNull();
    expect(rate(1, 4)).toBe(0.25);
    expect(rate(0, 0)).toBeNull();
  });

  it("groups origins as customer research, background agents and system", () => {
    expect(["user", "api", "mcp", "extension"].map(originGroup)).toEqual(["customer", "customer", "customer", "customer"]);
    expect(originGroup("agent")).toBe("background");
    expect(originGroup("system")).toBe("system");
    expect(originGroup("admin")).toBe("system");
  });
});

describe("calendar", () => {
  it("covers 30 whole UTC days ending with today", () => {
    const w = costWindow(new Date("2091-03-15T17:45:00Z"));
    expect(w.from.toISOString()).toBe("2091-02-14T00:00:00.000Z");
    expect(w.to.toISOString()).toBe("2091-03-16T00:00:00.000Z");
    expect(w.days).toHaveLength(30);
    expect(w.days[0]).toBe("2091-02-14");
    expect(w.days[29]).toBe("2091-03-15");
    expect(utcMonthStart(new Date("2091-03-15T17:45:00Z")).toISOString()).toBe("2091-03-01T00:00:00.000Z");
  });

  it("fills days without requests with zeros and sums the last days", () => {
    const w = costWindow(new Date("2091-03-15T01:00:00Z"));
    const days = fillDays(w.days, [toBreakdownRow(raw("2091-03-15", 1, 0.5)), toBreakdownRow(raw("2091-03-09", 2, 0)), toBreakdownRow(raw("2091-03-08", 4, 0))]);
    expect(days).toHaveLength(30);
    expect(days.filter((d) => d.calls > 0).map((d) => d.day)).toEqual(["2091-03-08", "2091-03-09", "2091-03-15"]);
    expect(lastDays(days, 1)).toEqual({ measured: 1, estimated: 0.5 });
    expect(lastDays(days, 7)).toEqual({ measured: 3, estimated: 0.5 });
    expect(lastDays(days, 30)).toEqual({ measured: 7, estimated: 0.5 });
  });
});

describe("30-day projection", () => {
  const day = (d: string, measured: number, estimated = 0, calls = 1): DaySpend => ({ day: d, calls, failedCalls: 0, spend: { measured, estimated } });

  it("averages the last seven complete days, leaving today out", () => {
    const series = [day("a", 100), ...Array.from({ length: 7 }, (_, i) => day(`d${i}`, 1, 0.1)), day("today", 50)];
    expect(projectNext30Days(series)).toEqual({ spend: { measured: 30, estimated: 3 }, basisDays: 7 });
  });

  it("counts only the days since the first request on a new deployment", () => {
    const series = [...Array.from({ length: 5 }, (_, i) => day(`q${i}`, 0, 0, 0)), day("x", 2), day("y", 4), day("today", 9)];
    expect(projectNext30Days(series)).toEqual({ spend: { measured: 90, estimated: 0 }, basisDays: 2 });
  });

  it("counts quiet days that follow earlier activity as days without spend", () => {
    const series = [day("old", 100), ...Array.from({ length: 5 }, (_, i) => day(`q${i}`, 0, 0, 0)), day("x", 7), day("y", 7), day("today", 9)];
    expect(projectNext30Days(series)).toEqual({ spend: { measured: 60, estimated: 0 }, basisDays: 7 });
  });

  it("projects nothing without history", () => {
    expect(projectNext30Days([day("today", 5)])).toEqual({ spend: { measured: 0, estimated: 0 }, basisDays: 0 });
  });
});

describe("failed requests", () => {
  it("splits their cost by source, counts the unpriced ones and ranks the reasons", () => {
    const s = summariseFailed([
      { cost_usd: "0.01000000", cost_source: "provider_reported", error_code: "rate_limited" },
      { cost_usd: 0.02, cost_source: "estimated", error_code: "timeout" },
      { cost_usd: null, cost_source: "unknown", error_code: "rate_limited" },
      { cost_usd: null, cost_source: "provider_reported", error_code: null },
    ]);
    expect(s).toEqual({
      calls: 4,
      spend: { measured: 0.01, estimated: 0.02 },
      unpricedCalls: 2,
      topCodes: [
        { code: "rate_limited", calls: 2 },
        { code: "timeout", calls: 1 },
        { code: "unknown", calls: 1 },
      ],
    });
  });
});
