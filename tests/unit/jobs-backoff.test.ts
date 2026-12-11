import { afterEach, describe, expect, it, vi } from "vitest";
import { AppError, FatalError, ProviderError, RetryableError, type ProviderErrorKind } from "@/lib/errors";
import {
  BACKOFF,
  JOB_ERROR_MAX_CHARS,
  MAX_REQUESTED_DELAY_SECONDS,
  OVERRUN_RETRY_SECONDS,
  WORKER_TIMING,
  backoffSeconds,
  holdFilters,
  isFinalAttempt,
  jobErrorText,
  jobStopTimes,
  mayClaim,
  outcomeOfFailure,
  planFailure,
  planOverrun,
  requestedDelaySeconds,
  retryDelaySeconds,
  unitHash,
} from "@/lib/jobs/policy";
import { enqueue, kickWorker, requestWorkerRun } from "@/lib/jobs/queue";
import { getHandler, isJobKind, parsePayload } from "@/lib/jobs/registry";
import { JOB_KINDS, type JobKind } from "@/lib/jobs/types";

/** Stable, different-looking job ids (shaped like the uuids the queue uses). */
function jobId(n: number): string {
  const hex = (n * 2654435761).toString(16).padStart(12, "0").slice(-12);
  return `3f2a9c1e-7b4d-4e6a-9c0f-${hex}`;
}

const IDS = Array.from({ length: 400 }, (_, i) => jobId(i + 1));
const JOB = { id: jobId(7), attempts: 1 };

describe("retry backoff", () => {
  it("waits 20 s, 60 s, 180 s, 540 s and then 15 minutes, each spread by at most 20 %", () => {
    const expected: [attempt: number, low: number, high: number][] = [
      [1, 16, 24],
      [2, 48, 72],
      [3, 144, 216],
      [4, 432, 648],
      [5, 720, 900],
      [6, 720, 900],
      [12, 720, 900],
    ];
    for (const [attempt, low, high] of expected) {
      for (const id of IDS) {
        const seconds = backoffSeconds(attempt, id);
        expect(seconds).toBeGreaterThanOrEqual(low);
        expect(seconds).toBeLessThanOrEqual(high);
        expect(Number.isInteger(seconds)).toBe(true);
      }
    }
  });

  it("never waits longer than 15 minutes, however many attempts", () => {
    for (const attempt of [5, 9, 17, 40, 1000, 1e9]) {
      for (const id of IDS.slice(0, 50)) expect(backoffSeconds(attempt, id)).toBeLessThanOrEqual(BACKOFF.capSeconds);
    }
  });

  it("gives the same wait every time for the same job and attempt", () => {
    for (const id of IDS.slice(0, 50)) {
      for (const attempt of [1, 2, 3, 6]) expect(backoffSeconds(attempt, id)).toBe(backoffSeconds(attempt, id));
    }
    // Pinned values: a change to the formula or the hash must be a deliberate one.
    expect([1, 2, 3, 4, 5, 9].map((attempt) => backoffSeconds(attempt, "job-a"))).toEqual([22, 65, 186, 634, 860, 844]);
  });

  it("spreads jobs that failed together across the whole range", () => {
    const waits = IDS.map((id) => backoffSeconds(3, id));
    expect(Math.min(...waits)).toBeLessThan(152);
    expect(Math.max(...waits)).toBeGreaterThan(208);
    expect(new Set(waits).size).toBeGreaterThan(50);
    const mean = waits.reduce((sum, w) => sum + w, 0) / waits.length;
    expect(mean).toBeGreaterThan(180 * 0.95);
    expect(mean).toBeLessThan(180 * 1.05);
  });

  it("does not give one job the same share of the spread on every attempt", () => {
    const shares = IDS.slice(0, 100).map((id) => [backoffSeconds(2, id) / 60, backoffSeconds(3, id) / 180] as const);
    const moved = shares.filter(([second, third]) => Math.abs(second - third) > 0.05).length;
    expect(moved).toBeGreaterThan(50);
  });

  it("treats a missing or impossible attempt number as the first attempt", () => {
    for (const attempt of [0, -3, Number.NaN, Number.NEGATIVE_INFINITY]) {
      const seconds = backoffSeconds(attempt, JOB.id);
      expect(seconds).toBeGreaterThanOrEqual(16);
      expect(seconds).toBeLessThanOrEqual(24);
    }
    expect(backoffSeconds(2.9, JOB.id)).toBe(backoffSeconds(2, JOB.id));
  });

  it("derives an even, stable spread from the job id", () => {
    const buckets = new Array<number>(10).fill(0);
    for (let i = 0; i < 5000; i++) {
      const u = unitHash(jobId(i));
      expect(u).toBeGreaterThanOrEqual(0);
      expect(u).toBeLessThan(1);
      buckets[Math.floor(u * 10)]++;
    }
    for (const count of buckets) {
      expect(count).toBeGreaterThan(400);
      expect(count).toBeLessThan(600);
    }
    expect(unitHash("same text")).toBe(unitHash("same text"));
    // Texts that differ only in their last character must not land next to each other.
    const neighbours = Array.from({ length: 200 }, (_, i) => Math.abs(unitHash(`${jobId(i)}:1`) - unitHash(`${jobId(i)}:2`)));
    expect(neighbours.filter((gap) => gap > 0.05).length).toBeGreaterThan(150);
  });
});

describe("the wait an error asks for", () => {
  it("uses a retryable error's own delay", () => {
    expect(requestedDelaySeconds(new RetryableError("later", { delaySeconds: 45 }))).toBe(45);
    expect(retryDelaySeconds(new RetryableError("later", { delaySeconds: 45 }), 3, JOB.id)).toBe(45);
    expect(retryDelaySeconds(new RetryableError("now", { delaySeconds: 0 }), 3, JOB.id)).toBe(0);
  });

  it("uses the provider's retry-after", () => {
    const limited = new ProviderError("rate_limited", "slow down", { status: 429, retryAfterSeconds: 30 });
    expect(requestedDelaySeconds(limited)).toBe(30);
    expect(retryDelaySeconds(limited, 1, JOB.id)).toBe(30);
  });

  it("prefers delaySeconds over retryAfterSeconds", () => {
    expect(requestedDelaySeconds({ delaySeconds: 5, retryAfterSeconds: 50 })).toBe(5);
    expect(requestedDelaySeconds({ delaySeconds: null, retryAfterSeconds: 50 })).toBe(50);
  });

  it("rounds up to whole seconds and caps absurd requests at one hour", () => {
    expect(requestedDelaySeconds(new RetryableError("later", { delaySeconds: 1.2 }))).toBe(2);
    expect(requestedDelaySeconds(new RetryableError("later", { delaySeconds: 86_400 }))).toBe(MAX_REQUESTED_DELAY_SECONDS);
    expect(MAX_REQUESTED_DELAY_SECONDS).toBe(3600);
  });

  it("falls back to the backoff schedule when nothing usable was asked for", () => {
    const noDelay: unknown[] = [
      new RetryableError("later"),
      new ProviderError("server", "oops"),
      new Error("boom"),
      new RetryableError("later", { delaySeconds: -5 }),
      new RetryableError("later", { delaySeconds: Number.NaN }),
      { delaySeconds: "30" },
      "a string",
      null,
      undefined,
    ];
    for (const err of noDelay) {
      expect(requestedDelaySeconds(err)).toBeNull();
      expect(retryDelaySeconds(err, 2, JOB.id)).toBe(backoffSeconds(2, JOB.id));
    }
  });
});

describe("what a failed attempt means", () => {
  it("never retries a fatal error", () => {
    for (const err of [new FatalError("the run does not exist"), new AppError("no"), new AppError("no", { retryable: false })]) {
      const plan = planFailure(err, JOB, false);
      expect(plan).toMatchObject({ reason: "fatal", retry: false, delaySeconds: 0, event: null, pausePaidBackground: false });
    }
    expect(planFailure(new FatalError("the run does not exist"), JOB, false).error).toBe("FatalError: the run does not exist");
  });

  it("retries a retryable error after the delay it asks for, or after the backoff", () => {
    expect(planFailure(new RetryableError("busy", { delaySeconds: 90 }), JOB, false)).toMatchObject({
      reason: "retryable",
      retry: true,
      delaySeconds: 90,
      event: null,
      pausePaidBackground: false,
    });
    expect(planFailure(new RetryableError("busy"), { id: JOB.id, attempts: 2 }, false).delaySeconds).toBe(backoffSeconds(2, JOB.id));
    expect(planFailure(new AppError("busy", { retryable: true }), JOB, false)).toMatchObject({ reason: "retryable", retry: true });
  });

  it("retries anything it does not recognise, with backoff", () => {
    const thrown: unknown[] = [new Error("boom"), new TypeError("x is not a function"), "a string", 42, null, undefined, { message: "odd" }];
    for (const err of thrown) {
      for (const attempts of [1, 2, 3]) {
        const plan = planFailure(err, { id: JOB.id, attempts }, false);
        expect(plan).toMatchObject({ reason: "unexpected", retry: true, event: null, pausePaidBackground: false });
        expect(plan.delaySeconds).toBe(backoffSeconds(attempts, JOB.id));
      }
    }
  });

  it("stops and pauses paid background work when the provider account is out of credit", () => {
    const plan = planFailure(new ProviderError("billing", "credits exhausted", { status: 402 }), JOB, false);
    expect(plan).toMatchObject({ reason: "provider_billing", retry: false, delaySeconds: 0, pausePaidBackground: true });
    expect(plan.event).toMatchObject({ level: "error", source: "provider", code: "provider_billing" });
    expect(plan.event?.message).toMatch(/out of credit/i);
  });

  it("stops and tells the operator when the provider rejects the key, the request or the model", () => {
    const fatalKinds: ProviderErrorKind[] = ["auth", "not_configured", "invalid_request", "model_unavailable"];
    for (const kind of fatalKinds) {
      const plan = planFailure(new ProviderError(kind, "refused", { status: 400 }), JOB, false);
      expect(plan).toMatchObject({ reason: "provider_fatal", retry: false, delaySeconds: 0, pausePaidBackground: false });
      expect(plan.event).toMatchObject({ level: "error", source: "provider", code: `provider_${kind}` });
      expect(plan.event?.message.length).toBeGreaterThan(10);
    }
  });

  it("retries provider trouble that can pass, without bothering the operator", () => {
    const passing: ProviderErrorKind[] = ["rate_limited", "overloaded", "server", "timeout", "network", "incomplete", "parse"];
    for (const kind of passing) {
      const plan = planFailure(new ProviderError(kind, "try again"), { id: JOB.id, attempts: 2 }, false);
      expect(plan).toMatchObject({ reason: "retryable", retry: true, event: null, pausePaidBackground: false });
      expect(plan.delaySeconds).toBe(backoffSeconds(2, JOB.id));
    }
    expect(planFailure(new ProviderError("rate_limited", "slow down", { retryAfterSeconds: 12 }), JOB, false).delaySeconds).toBe(12);
  });

  it("treats running out of time as a pause in the work, not as a crash", () => {
    const outOfTime: unknown[] = [
      new DOMException("This operation was aborted", "AbortError"),
      new Error("socket closed while aborting"),
      new RetryableError("stopping"),
      new ProviderError("aborted", "cancelled"),
      new ProviderError("network", "connection reset"),
      undefined,
    ];
    for (const err of outOfTime) {
      const plan = planFailure(err, { id: JOB.id, attempts: 3 }, true);
      expect(plan).toMatchObject({ reason: "deadline", retry: true, delaySeconds: 0, event: null, pausePaidBackground: false });
      expect(plan.error).toMatch(/ran out of time/i);
    }
    // The provider client reports our own cancellation as "aborted", whatever the flag says.
    expect(planFailure(new ProviderError("aborted", "cancelled"), JOB, false)).toMatchObject({ reason: "deadline", retry: true, delaySeconds: 0 });
    // An explicit wait is still honoured.
    expect(planFailure(new RetryableError("stopping", { delaySeconds: 40 }), JOB, true)).toMatchObject({ reason: "deadline", delaySeconds: 40 });
  });

  it("believes a handler that says 'never retry', even when its time was up", () => {
    expect(planFailure(new FatalError("the request is invalid"), JOB, true)).toMatchObject({ reason: "fatal", retry: false });
    expect(planFailure(new ProviderError("billing", "credits exhausted"), JOB, true)).toMatchObject({ reason: "provider_billing", retry: false, pausePaidBackground: true });
    expect(planFailure(new ProviderError("auth", "bad key"), JOB, true)).toMatchObject({ reason: "provider_fatal", retry: false });
  });

  it("hands a job that ignored its stop signal back to the queue and reports it", () => {
    const plan = planOverrun();
    expect(plan).toMatchObject({ reason: "overrun", retry: true, delaySeconds: OVERRUN_RETRY_SECONDS, pausePaidBackground: false });
    expect(plan.event).toMatchObject({ level: "warn", source: "jobs", code: "job_overran" });
  });

  it("stores a short, single-line error", () => {
    const long = new Error(`line one\n   line two\t${"x".repeat(5000)}`);
    const text = jobErrorText(long);
    expect(text.length).toBe(JOB_ERROR_MAX_CHARS);
    expect(text).not.toMatch(/[\n\t]/);
    expect(text.startsWith("Error: line one line two x")).toBe(true);
    expect(planFailure(long, JOB, false).error).toBe(text);
    expect(jobErrorText("plain text")).toBe("plain text");
    expect(jobErrorText(undefined)).toBe("undefined");
  });

  it("counts an attempt the way the database settled it", () => {
    // intel.fail_job answers "queued" only when a retry was asked for AND attempts remain.
    expect(outcomeOfFailure("queued")).toBe("retried");
    expect(outcomeOfFailure("failed")).toBe("failed");
    // No answer: the job was no longer held by this worker.
    expect(outcomeOfFailure(null)).toBe("lost");
    expect(outcomeOfFailure("running")).toBe("lost");
  });

  it("knows the final attempt", () => {
    expect(isFinalAttempt(1, 3)).toBe(false);
    expect(isFinalAttempt(2, 3)).toBe(false);
    expect(isFinalAttempt(3, 3)).toBe(true);
    expect(isFinalAttempt(4, 3)).toBe(true);
    expect(isFinalAttempt(1, 1)).toBe(true);
  });
});

describe("timing of one worker invocation", () => {
  it("uses a 330 s lease, stops claiming 75 s before the end and stops jobs 10 s before their time is up", () => {
    expect(WORKER_TIMING.leaseSeconds).toBe(330);
    expect(WORKER_TIMING.claimCutoffMs).toBe(75_000);
    expect(WORKER_TIMING.abortMarginMs).toBe(10_000);
    expect(WORKER_TIMING.giveUpMarginMs).toBeLessThan(WORKER_TIMING.abortMarginMs);
  });

  it("claims only while at least 75 s of the invocation remain", () => {
    const end = 1_000_000;
    expect(mayClaim(end - 280_000, end)).toBe(true);
    expect(mayClaim(end - 75_000, end)).toBe(true);
    expect(mayClaim(end - 74_999, end)).toBe(false);
    expect(mayClaim(end, end)).toBe(false);
    expect(mayClaim(end + 5_000, end)).toBe(false);
    expect(mayClaim(0, 60_000)).toBe(false);
  });

  it("stops a job 10 s before the earlier of its lease end and the invocation's end", () => {
    const start = 5_000_000;
    // An invocation of 280 s: the invocation ends before the 330 s lease does.
    expect(jobStopTimes(start + 330_000, start + 280_000)).toEqual({ deadline: start + 280_000, abortAt: start + 270_000, giveUpAt: start + 277_000 });
    // A long invocation: the lease ends first.
    expect(jobStopTimes(start + 330_000, start + 780_000)).toEqual({ deadline: start + 330_000, abortAt: start + 320_000, giveUpAt: start + 327_000 });
  });

  it("lets a longer lease move a job's deadline, but never past the invocation", () => {
    const start = 5_000_000;
    const budgetEnd = start + 780_000;
    const first = jobStopTimes(start + 330_000, budgetEnd);
    const extended = jobStopTimes(start + 300_000 + 330_000, budgetEnd);
    expect(extended.abortAt).toBeGreaterThan(first.abortAt);
    expect(extended.deadline).toBe(start + 630_000);
    const extendedAgain = jobStopTimes(start + 600_000 + 330_000, budgetEnd);
    expect(extendedAgain.deadline).toBe(budgetEnd);
    expect(extendedAgain.abortAt).toBe(budgetEnd - 10_000);
  });

  it("never gives up on a job before telling it to stop", () => {
    const odd = { ...WORKER_TIMING, abortMarginMs: 1_000, giveUpMarginMs: 4_000 };
    const times = jobStopTimes(100_000, 100_000, odd);
    expect(times.giveUpAt).toBeGreaterThanOrEqual(times.abortAt);
  });
});

describe("operator holds as queue filters", () => {
  it("adds nothing when nothing is held", () => {
    expect(holdFilters({ paid: false, background: false, lenses: [] })).toEqual([]);
  });

  it("keeps customer work and unpaid background work while paid background work is held", () => {
    expect(holdFilters({ paid: true, background: false, lenses: [] })).toEqual(["background.eq.false,paid.eq.false"]);
  });

  it("keeps only customer work while all background work is held", () => {
    expect(holdFilters({ paid: true, background: true, lenses: ["standouts"] })).toEqual(["background.eq.false"]);
  });

  it("holds only the background jobs of paused agents, with their keys quoted", () => {
    expect(holdFilters({ paid: false, background: false, lenses: ["standouts", 'odd "key", (x)'] })).toEqual([
      'background.eq.false,lens.is.null,lens.not.in.("standouts","odd \\"key\\", (x)")',
    ]);
    expect(holdFilters({ paid: true, background: false, lenses: ["voices"] })).toHaveLength(2);
  });
});

describe("handler registry", () => {
  it("has a handler file for every job kind", async () => {
    expect(JOB_KINDS).toHaveLength(16);
    for (const kind of JOB_KINDS) {
      expect(isJobKind(kind)).toBe(true);
      expect(typeof (await getHandler(kind))).toBe("function");
    }
  });

  it("does not know kinds that are not registered", async () => {
    for (const value of ["research.unknown", "", "toString", "constructor", "__proto__", 7, null, undefined]) expect(isJobKind(value)).toBe(false);
    const stranger = getHandler("made.up" as JobKind);
    await expect(stranger).rejects.toBeInstanceOf(RetryableError);
    await expect(stranger).rejects.toMatchObject({ code: "handler_unknown" });
  });

  it("accepts the payload of every kind as its type declares it", () => {
    const valid: { [K in JobKind]: unknown } = {
      "research.plan": { runId: "r1" },
      "research.search": { runId: "r1", searchId: "s1" },
      "research.evaluate": { runId: "r1", round: 2 },
      "research.baseline": { runId: "r1", creatorId: "c1" },
      "research.synthesize": { runId: "r1" },
      "research.followup": { messageId: "m1" },
      "content.generate": { draftId: "d1" },
      "sweep.start": { topicId: "t1", lenses: ["standouts", "voices"], reason: "onboarding" },
      "sweep.finish": { runId: "r1" },
      "lens.analyze": { runId: "r1", topicId: "t1", lens: "standouts" },
      "agent.tick": { agent: "housekeeping" },
      "post.refresh": { postIds: ["p1", "p2"] },
      "brief.generate": { userId: "u1", date: "2026-12-11" },
      "email.send": { template: "welcome", userId: null, to: "a@example.test", data: { name: "A" } },
      "topics.resolve": { userId: "u1", text: "technical seo" },
      "creator.report": { reportId: "g1" },
    };
    for (const kind of JOB_KINDS) expect(parsePayload(kind, valid[kind])).toBe(valid[kind]);
    expect(parsePayload("research.evaluate", { runId: "r1", round: 1, reassess: true })).toEqual({ runId: "r1", round: 1, reassess: true });
  });

  it("returns the stored payload untouched, including fields it does not know", () => {
    const stored = { runId: "r1", addedByANewerVersion: { deep: true } };
    expect(parsePayload("research.plan", stored)).toBe(stored);
  });

  it("rejects a malformed payload for good, naming the fields but never their values", () => {
    const secret = "what the customer typed";
    const bad: [JobKind, unknown][] = [
      ["research.plan", {}],
      ["research.plan", { runId: 12 }],
      ["research.plan", { runId: "" }],
      ["research.plan", null],
      ["research.plan", "r1"],
      ["research.plan", [{ runId: "r1" }]],
      ["research.search", { runId: "r1" }],
      ["research.evaluate", { runId: "r1", round: "2" }],
      ["sweep.start", { topicId: "t1", lenses: ["standouts"], reason: "whenever" }],
      ["sweep.start", { topicId: "t1", lenses: "standouts", reason: "manual" }],
      ["email.send", { template: "welcome", userId: null, to: null }],
      ["email.send", { template: "welcome", userId: 5, to: null, data: {} }],
      ["topics.resolve", { userId: "u1", text: { value: secret } }],
      ["post.refresh", { postIds: [1, 2] }],
    ];
    for (const [kind, payload] of bad) {
      let thrown: unknown = null;
      try {
        parsePayload(kind, payload);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(FatalError);
      expect(thrown).toMatchObject({ code: "invalid_payload", retryable: false });
      expect((thrown as FatalError).message).not.toContain(secret);
    }
    expect(() => parsePayload("topics.resolve", { userId: "u1", text: { value: secret } })).toThrow(/text/);
    expect(() => parsePayload("research.search", { runId: "r1" })).toThrow(/searchId/);
  });
});

describe("enqueue", () => {
  it("refuses a job kind that does not exist before touching the database", async () => {
    const attempt = enqueue("made.up" as JobKind, { runId: "r1" });
    await expect(attempt).rejects.toBeInstanceOf(FatalError);
    await expect(attempt).rejects.toMatchObject({ code: "unknown_job_kind" });
  });

  it("refuses an invalid start time", async () => {
    await expect(enqueue("research.plan", { runId: "r1" }, { runAt: new Date("not a date") })).rejects.toMatchObject({ code: "invalid_run_at" });
  });
});

describe("waking the worker", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  function stubFetch(impl: (...args: Parameters<typeof fetch>) => Promise<Response>) {
    const mock = vi.fn(impl);
    vi.stubGlobal("fetch", mock);
    return mock;
  }

  /** Pretend to be the running application rather than the test runner. */
  function asApplication(secret: string | undefined) {
    vi.stubEnv("VITEST", "");
    vi.stubEnv("CRON_SECRET", secret);
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://intel.example.test/");
  }

  it("does nothing inside the test runner", async () => {
    const fetchMock = stubFetch(async () => new Response(null, { status: 202 }));
    vi.stubEnv("CRON_SECRET", "test-secret");
    expect(await requestWorkerRun()).toBe(false);
    expect(kickWorker()).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does nothing without a CRON_SECRET", async () => {
    const fetchMock = stubFetch(async () => new Response(null, { status: 202 }));
    for (const secret of [undefined, "", "   "]) {
      asApplication(secret);
      expect(await requestWorkerRun()).toBe(false);
      expect(kickWorker()).toBeUndefined();
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("posts to the worker endpoint with the cron secret", async () => {
    const fetchMock = stubFetch(async () => new Response(null, { status: 202 }));
    asApplication("s3cret");
    expect(await requestWorkerRun()).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://intel.example.test/api/worker/run");
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer s3cret");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("returns at once and swallows every failure", async () => {
    asApplication("s3cret");
    const refusing = stubFetch(async () => new Response("no", { status: 401 }));
    expect(await requestWorkerRun()).toBe(false);
    expect(refusing).toHaveBeenCalledTimes(1);

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const failing = stubFetch(async () => {
        throw new TypeError("fetch failed");
      });
      expect(await requestWorkerRun()).toBe(false);
      expect(kickWorker()).toBeUndefined();
      await vi.waitFor(() => expect(failing).toHaveBeenCalledTimes(2));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
