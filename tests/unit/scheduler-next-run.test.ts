import { describe, expect, it } from "vitest";
import { nextRunAfter } from "@/lib/jobs/scheduler";

describe("agent schedule grid", () => {
  const now = new Date("2026-12-11T10:07:30Z");

  it("keeps an hourly agent on its hour when the tick runs late", () => {
    expect(nextRunAfter("2026-12-11T10:00:00Z", 60, now).toISOString()).toBe("2026-12-11T11:00:00.000Z");
  });

  it("skips slots that were missed while nothing ran", () => {
    expect(nextRunAfter("2026-12-11T06:00:00Z", 60, now).toISOString()).toBe("2026-12-11T11:00:00.000Z");
  });

  it("counts from now for a first run or an unreadable value", () => {
    expect(nextRunAfter(null, 30, now).toISOString()).toBe("2026-12-11T10:37:30.000Z");
    expect(nextRunAfter("not a date", 30, now).toISOString()).toBe("2026-12-11T10:37:30.000Z");
  });

  it("never schedules in the past or at the same moment", () => {
    expect(nextRunAfter("2026-12-11T10:07:30Z", 1, now).getTime()).toBeGreaterThan(now.getTime());
  });
});
