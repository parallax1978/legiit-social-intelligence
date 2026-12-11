import { describe, expect, it } from "vitest";
import { POLL_INTERVAL_MS, pollUntil } from "@/lib/mcp/poll";

/** A clock that only moves when the code under test sleeps. */
function fakeTime(start = 1_000_000) {
  let now = start;
  const sleeps: number[] = [];
  return {
    clock: () => now,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      now += ms;
    },
    sleeps,
    elapsed: () => now - start,
  };
}

/** A stored state that becomes "done" after `after` reads. */
function store(after: number, missing = false) {
  let reads = 0;
  return {
    read: async () => {
      reads += 1;
      if (missing) return null;
      return { status: reads > after ? "done" : "running", reads };
    },
    reads: () => reads,
  };
}

const done = (v: { status: string }) => v.status === "done";

describe("waiting for stored work", () => {
  it("reads once and answers at once when asked not to wait", async () => {
    const time = fakeTime();
    const s = store(5);
    const value = await pollUntil(s.read, done, { waitMs: 0, clock: time.clock, sleep: time.sleep });
    expect(value).toMatchObject({ status: "running" });
    expect(s.reads()).toBe(1);
    expect(time.sleeps).toEqual([]);
  });

  it("stops as soon as the work is done", async () => {
    const time = fakeTime();
    const s = store(2);
    const value = await pollUntil(s.read, done, { waitMs: 50_000, clock: time.clock, sleep: time.sleep });
    expect(value).toMatchObject({ status: "done", reads: 3 });
    expect(time.sleeps).toEqual([POLL_INTERVAL_MS, POLL_INTERVAL_MS]);
  });

  it("gives up after the wait and returns the last state read", async () => {
    const time = fakeTime();
    const s = store(1_000);
    const value = await pollUntil(s.read, done, { waitMs: 5_000, clock: time.clock, sleep: time.sleep });
    expect(value).toMatchObject({ status: "running" });
    expect(time.elapsed()).toBe(5_000);
    expect(time.sleeps).toEqual([2_000, 2_000, 1_000]);
    expect(s.reads()).toBe(4);
  });

  it("never waits past the request's deadline", async () => {
    const time = fakeTime();
    const s = store(1_000);
    await pollUntil(s.read, done, { waitMs: 50_000, deadline: time.clock() + 3_000, clock: time.clock, sleep: time.sleep });
    expect(time.elapsed()).toBe(3_000);
    const late = fakeTime();
    const t = store(1_000);
    await pollUntil(t.read, done, { waitMs: 50_000, deadline: late.clock() - 1, clock: late.clock, sleep: late.sleep });
    expect(t.reads()).toBe(1);
  });

  it("stops at once when the thing does not exist", async () => {
    const time = fakeTime();
    const s = store(0, true);
    expect(await pollUntil(s.read, done, { waitMs: 50_000, clock: time.clock, sleep: time.sleep })).toBeNull();
    expect(s.reads()).toBe(1);
  });

  it("works with the real clock for short waits", async () => {
    const s = store(1);
    const value = await pollUntil(s.read, done, { waitMs: 1_000, intervalMs: 50 });
    expect(value).toMatchObject({ status: "done" });
  });
});
