import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

/**
 * The operational entry points: /api/cron/tick, /api/worker/run and /api/health.
 * Nothing here touches the database or the network: the scheduler, the worker, the heartbeat and
 * the database client are replaced, and `after()` callbacks are collected and run by hand.
 */

const pending: (() => unknown)[] = [];

vi.mock("next/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/server")>();
  return {
    ...actual,
    after: vi.fn((task: () => unknown) => {
      pending.push(task);
    }),
    connection: vi.fn(async () => undefined),
  };
});

vi.mock("@/lib/jobs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/jobs")>();
  return {
    ...actual,
    runWorker: vi.fn(),
    runSchedulerTick: vi.fn(),
    requestWorkerRun: vi.fn(actual.requestWorkerRun),
  };
});

vi.mock("@/lib/admin/scheduler-hooks", () => ({ schedulerHooks: () => ({}) }));
vi.mock("@/lib/admin/heartbeat", () => ({ recordHeartbeat: vi.fn(async () => undefined) }));
vi.mock("@/lib/events", () => ({ logEvent: vi.fn(async () => undefined), audit: vi.fn(async () => undefined) }));
vi.mock("@/lib/supabase/service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/supabase/service")>();
  return { ...actual, svc: vi.fn() };
});

const { runWorker, runSchedulerTick, requestWorkerRun } = await import("@/lib/jobs");
const { recordHeartbeat } = await import("@/lib/admin/heartbeat");
const { logEvent } = await import("@/lib/events");
const { svc } = await import("@/lib/supabase/service");
const { isAuthorized, runWorkerInvocation, WORKER_BUDGET_MS } = await import("@/lib/admin/entry");
const tickRoute = await import("@/app/api/cron/tick/route");
const workerRoute = await import("@/app/api/worker/run/route");
const healthRoute = await import("@/app/api/health/route");
const realRequestWorkerRun = vi.mocked(requestWorkerRun).getMockImplementation();

const SECRET = "unit-test-cron-secret-0123456789";
const SITE = "https://intel.example.test";

function request(path: string, method: "GET" | "POST", authorization?: string): NextRequest {
  return new NextRequest(`${SITE}${path}`, { method, headers: authorization === undefined ? {} : { authorization } });
}

async function runPending(): Promise<void> {
  while (pending.length > 0) await pending.shift()?.();
}

beforeEach(() => {
  pending.length = 0;
  vi.stubEnv("CRON_SECRET", SECRET);
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", SITE);
  vi.mocked(runSchedulerTick).mockResolvedValue({ agentTicks: 2, sweeps: 1, recovered: 0, skipped: ["refresher: paid background work is paused", "plan topic sweeps: boom"] });
  vi.mocked(runWorker).mockResolvedValue({ workerId: "w", claimed: 3, done: 3, retried: 0, failed: 0, elapsedMs: 1500, moreWork: false });
  vi.mocked(requestWorkerRun).mockImplementation(async () => true);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("the bearer secret", () => {
  it("accepts only the configured secret, compared in constant time", () => {
    expect(isAuthorized(`Bearer ${SECRET}`, SECRET)).toBe(true);
    expect(isAuthorized(`bearer ${SECRET}`, SECRET)).toBe(true);
    expect(isAuthorized(`Bearer ${SECRET}x`, SECRET)).toBe(false);
    expect(isAuthorized(`Bearer ${SECRET.slice(0, -1)}`, SECRET)).toBe(false);
    expect(isAuthorized(SECRET, SECRET)).toBe(false);
    expect(isAuthorized(`Basic ${SECRET}`, SECRET)).toBe(false);
    expect(isAuthorized(null, SECRET)).toBe(false);
    expect(isAuthorized("Bearer ", SECRET)).toBe(false);
  });

  it("refuses everything when no secret is configured", () => {
    expect(isAuthorized("Bearer anything", null)).toBe(false);
    vi.stubEnv("CRON_SECRET", "");
    expect(isAuthorized("Bearer anything")).toBe(false);
    expect(isAuthorized("Bearer ")).toBe(false);
  });
});

describe("/api/cron/tick", () => {
  it.each(["GET", "POST"] as const)("%s refuses a missing or wrong secret and does nothing", async (method) => {
    const handler = method === "GET" ? tickRoute.GET : tickRoute.POST;
    for (const auth of [undefined, "Bearer wrong", `Token ${SECRET}`]) {
      const res = await handler(request("/api/cron/tick", method, auth));
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "unauthorized" });
    }
    expect(runSchedulerTick).not.toHaveBeenCalled();
    expect(pending).toHaveLength(0);
  });

  it.each(["GET", "POST"] as const)("%s runs one tick, records it and wakes one worker after answering", async (method) => {
    const handler = method === "GET" ? tickRoute.GET : tickRoute.POST;
    const res = await handler(request("/api/cron/tick", method, `Bearer ${SECRET}`));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ ok: true, agentTicks: 2, sweeps: 1, recovered: 0, held: 1, failedSteps: 1 });
    expect(runSchedulerTick).toHaveBeenCalledTimes(1);
    expect(vi.mocked(runSchedulerTick).mock.calls[0][0]).toBeInstanceOf(Date);
    expect(recordHeartbeat).toHaveBeenCalledWith("scheduler", expect.any(Date), { agentTicks: 2, sweeps: 1, recovered: 0, held: 1, failedSteps: 1 });
    expect(requestWorkerRun).not.toHaveBeenCalled();
    expect(pending).toHaveLength(1);
    await runPending();
    expect(requestWorkerRun).toHaveBeenCalledTimes(1);
  });

  it("answers with JSON and records an event when the tick itself breaks", async () => {
    vi.mocked(runSchedulerTick).mockRejectedValue(new Error("database gone"));
    const res = await tickRoute.GET(request("/api/cron/tick", "GET", `Bearer ${SECRET}`));
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ ok: false });
    expect(logEvent).toHaveBeenCalledWith("error", "cron", "The scheduler tick failed", expect.any(Object), "cron_tick_failed");
  });
});

describe("/api/worker/run", () => {
  it.each(["GET", "POST"] as const)("%s refuses a missing or wrong secret", async (method) => {
    const handler = method === "GET" ? workerRoute.GET : workerRoute.POST;
    for (const auth of [undefined, "Bearer nope"]) {
      const res = await handler(request("/api/worker/run", method, auth));
      expect(res.status).toBe(401);
    }
    expect(pending).toHaveLength(0);
    expect(runWorker).not.toHaveBeenCalled();
  });

  it("answers 202 at once and runs exactly one worker after the response", async () => {
    const res = await workerRoute.POST(request("/api/worker/run", "POST", `Bearer ${SECRET}`));
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ accepted: true });
    expect(runWorker).not.toHaveBeenCalled();
    expect(pending).toHaveLength(1);
    await runPending();
    expect(runWorker).toHaveBeenCalledTimes(1);
    expect(runWorker).toHaveBeenCalledWith({ budgetMs: WORKER_BUDGET_MS });
    expect(WORKER_BUDGET_MS).toBeLessThan(300_000);
    expect(recordHeartbeat).toHaveBeenCalledWith("worker", expect.any(Date), expect.objectContaining({ claimed: 3, done: 3, moreWork: false }));
    expect(requestWorkerRun).not.toHaveBeenCalled();
  });

  it("asks for the next invocation when ready work is left, never a second worker in this one", async () => {
    vi.mocked(runWorker).mockResolvedValue({ workerId: "w", claimed: 4, done: 4, retried: 0, failed: 0, elapsedMs: 200_000, moreWork: true });
    const summary = await runWorkerInvocation(new Date("2091-01-01T00:00:00Z"));
    expect(summary?.moreWork).toBe(true);
    expect(runWorker).toHaveBeenCalledTimes(1);
    expect(requestWorkerRun).toHaveBeenCalledTimes(1);
    expect(vi.mocked(recordHeartbeat).mock.calls[0][1].toISOString()).toBe("2091-01-01T00:03:20.000Z");
  });

  it("records a failed invocation instead of throwing", async () => {
    vi.mocked(runWorker).mockRejectedValue(new Error("claim failed"));
    await expect(runWorkerInvocation(new Date())).resolves.toBeNull();
    expect(logEvent).toHaveBeenCalledWith("error", "worker", "The worker invocation failed", expect.any(Object), "worker_invocation_failed");
    expect(recordHeartbeat).toHaveBeenCalledWith("worker", expect.any(Date), { error: true });
    expect(requestWorkerRun).not.toHaveBeenCalled();
  });
});

describe("customer research does not depend on the scheduler", () => {
  it("requestWorkerRun reaches the worker route with the secret, and the route starts a worker", async () => {
    if (!realRequestWorkerRun) throw new Error("real requestWorkerRun not captured");
    vi.mocked(requestWorkerRun).mockImplementation(realRequestWorkerRun);
    vi.stubEnv("VITEST", ""); // requestWorkerRun stays silent inside the test runner unless told otherwise
    const seen: { url: string; method: string; auth: string | null }[] = [];
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      seen.push({ url, method: init?.method ?? "GET", auth: headers.get("authorization") });
      return workerRoute.POST(new NextRequest(url, { method: init?.method, headers }));
    });

    await expect(requestWorkerRun()).resolves.toBe(true);
    expect(seen).toEqual([{ url: `${SITE}/api/worker/run`, method: "POST", auth: `Bearer ${SECRET}` }]);
    expect(pending).toHaveLength(1);
    await runPending();
    expect(runWorker).toHaveBeenCalledTimes(1);
  });

  it("a wrong secret on either side is refused", async () => {
    if (!realRequestWorkerRun) throw new Error("real requestWorkerRun not captured");
    vi.mocked(requestWorkerRun).mockImplementation(realRequestWorkerRun);
    vi.stubEnv("VITEST", "");
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      headers.set("authorization", "Bearer someone-else");
      return workerRoute.POST(new NextRequest(String(input), { method: init?.method, headers }));
    });
    await expect(requestWorkerRun()).resolves.toBe(false);
    expect(pending).toHaveLength(0);
  });
});

describe("/api/health", () => {
  function fakeDb(result: { error: { message: string } | null } | Error) {
    const chain = {
      from: () => chain,
      select: () => chain,
      limit: () => chain,
      abortSignal: () => (result instanceof Error ? Promise.reject(result) : Promise.resolve({ data: [], ...result })),
    };
    return chain;
  }

  it("says only whether the application can read its database", async () => {
    vi.mocked(svc).mockReturnValue(fakeDb({ error: null }) as unknown as ReturnType<typeof svc>);
    const ok = await healthRoute.GET();
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true });

    vi.mocked(svc).mockReturnValue(fakeDb({ error: { message: "down" } }) as unknown as ReturnType<typeof svc>);
    const down = await healthRoute.GET();
    expect(down.status).toBe(503);
    expect(await down.json()).toEqual({ ok: false });

    vi.mocked(svc).mockReturnValue(fakeDb(new Error("socket hang up")) as unknown as ReturnType<typeof svc>);
    const broken = await healthRoute.GET();
    expect(broken.status).toBe(503);
    expect(await broken.json()).toEqual({ ok: false });
    expect(broken.headers.get("cache-control")).toBe("no-store");
  });
});
