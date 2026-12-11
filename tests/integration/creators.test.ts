import { createClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Actor } from "@/lib/auth/actor";
import { WORDING_UNAVAILABLE } from "@/lib/creators/grade";
import { getCreatorHistory } from "@/lib/creators/history";
import { getPublicCreator, listPublicCreators } from "@/lib/creators/public";
import { leaveRankings, listMyRankings, listRankings } from "@/lib/creators/rankings";
import {
  getCreatorReport,
  listCreatorReports,
  notFoundMessage,
  requestCreatorReport,
  runCreatorReport,
  visitorReportBucket,
} from "@/lib/creators/report";
import { CreatorReportSchema, PUBLIC_DATA_LIMITATION, parsePublicGradeSummary, type RankingItem } from "@/lib/creators/types";
import { VERIFICATION_ALPHABET, bioContainsCode, confirmVerification, startVerification, verificationCode } from "@/lib/creators/verify";
import { env } from "@/lib/env";
import { ProviderError } from "@/lib/errors";
import type { JobContext } from "@/lib/jobs/types";
import { buckets, peekLimit } from "@/lib/limits";
import { ResearchError } from "@/lib/research/errors";
import { getPolicy } from "@/lib/settings/store";
import type { Database } from "@/lib/supabase/database.types";
import { svc } from "@/lib/supabase/service";
import { configureFake, fakeProvider } from "@/lib/xai/fake";
import { deleteJobs, drainJobs } from "../support/drain";

/**
 * Creator reports, history, public pages and rankings against the local database, with the
 * offline provider. Every row is unique to this file (random suffix) and removed afterwards.
 */

const suffix = Math.random().toString(36).slice(2, 8).padEnd(6, "0");
const PREFIX = `itc${suffix}`;
const PASSWORD = `It-${suffix}-Pw-9x!`;
const DAY_SECONDS = 86_400;
const LONG = 120_000;

const handleOf = (tag: string) => `${PREFIX}${tag}`;
const userIds: string[] = [];
const reportIds = new Set<string>();
const visitorIps = new Set<string>();
const removalIds: string[] = [];

/* ------------------------------------------------------------------------------------------------
 * Provider script: per-handle behaviour on top of the offline provider
 * ---------------------------------------------------------------------------------------------- */

const timelineCost = new Map<string, number>();
const gradeCost = new Map<string, number>();
const unusableTimeline = new Set<string>();
const failingGrade = new Set<string>();
const bios = new Map<string, string>();
const calls = { timeline: [] as string[], profile: [] as string[], grade: [] as string[] };
const count = (list: string[], handle: string) => list.filter((h) => h === handle).length;

beforeAll(() => {
  configureFake({ latency: false });
  const original = {
    fetchTimeline: fakeProvider.fetchTimeline.bind(fakeProvider),
    fetchProfile: fakeProvider.fetchProfile.bind(fakeProvider),
    gradeCreator: fakeProvider.gradeCreator.bind(fakeProvider),
  };
  vi.spyOn(fakeProvider, "fetchTimeline").mockImplementation(async (ctx, input) => {
    const key = input.handle.toLowerCase();
    calls.timeline.push(key);
    const result = await original.fetchTimeline(ctx, input);
    if (unusableTimeline.has(key)) {
      return { ...result, data: { ...result.data, usable: false, unusableReason: "nothing_fetched" as const, candidates: [], profile: null, postsFetched: 0 } };
    }
    return { ...result, costUsd: timelineCost.get(key) ?? result.costUsd };
  });
  vi.spyOn(fakeProvider, "fetchProfile").mockImplementation(async (ctx, input) => {
    const key = input.handle.toLowerCase();
    calls.profile.push(key);
    const result = await original.fetchProfile(ctx, input);
    const bio = bios.get(key);
    if (bio !== undefined && result.data.profile) return { ...result, data: { ...result.data, profile: { ...result.data.profile, bio } } };
    return result;
  });
  vi.spyOn(fakeProvider, "gradeCreator").mockImplementation(async (ctx, input) => {
    const key = input.handle.toLowerCase();
    calls.grade.push(key);
    if (failingGrade.has(key)) throw new ProviderError("server", "Test: the writer is unavailable");
    const result = await original.gradeCreator(ctx, input);
    return { ...result, costUsd: gradeCost.get(key) ?? result.costUsd };
  });
});

/* ------------------------------------------------------------------------------------------------
 * Accounts
 * ---------------------------------------------------------------------------------------------- */

type TestActor = Actor & { email: string };

/** A confirmed test account whose reads go through its own signed-in client (row-level security applies). */
async function createActor(label: string): Promise<TestActor> {
  const email = `it-${suffix}-${label}@example.test`;
  const { data, error } = await svc().auth.admin.createUser({ email, password: PASSWORD, email_confirm: true });
  if (error || !data.user) throw new Error(`could not create test user ${label}: ${error?.message ?? "no user"}`);
  userIds.push(data.user.id);
  const db = createClient<Database, "intel">(env.supabaseUrl(), env.supabaseAnonKey(), {
    db: { schema: "intel" },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  const signIn = await db.auth.signInWithPassword({ email, password: PASSWORD });
  if (signIn.error) throw new Error(`could not sign in test user ${label}: ${signIn.error.message}`);
  return { userId: data.user.id, email, emailVerified: true, isAdmin: false, via: "session", scopes: ["*"], db };
}

async function gradesUsed(userId: string): Promise<number> {
  return (await peekLimit(buckets.usage("grades", userId), { limit: 1, windowSeconds: DAY_SECONDS })).used;
}

async function request(actor: Actor | null, handle: string, opts: { ip?: string; via?: "app" | "public" } = {}) {
  const result = await requestCreatorReport(actor, { handle, via: opts.via ?? (actor ? "app" : "public") }, { ip: opts.ip });
  reportIds.add(result.reportId);
  return result;
}

async function drain(reportId: string) {
  return drainJobs({ dedupePrefix: `creator-report:${reportId}` });
}

async function reportRow(id: string) {
  const { data, error } = await svc().from("creator_reports").select("*").eq("id", id).maybeSingle();
  if (error) throw new Error(error.message);
  return data;
}

async function creatorRow(handle: string) {
  const { data, error } = await svc().from("creators").select("id, status, is_public, grade, grade_updated_at").eq("handle_lower", handle).maybeSingle();
  if (error) throw new Error(error.message);
  return data;
}

async function allRankings(): Promise<RankingItem[]> {
  const items: RankingItem[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 50; page++) {
    const list = await listRankings({ limit: 100, cursor });
    items.push(...list.items);
    if (!list.nextCursor) break;
    cursor = list.nextCursor;
  }
  return items;
}

async function expectResearchError(promise: Promise<unknown>, code: string): Promise<ResearchError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(ResearchError);
    expect((err as ResearchError).code).toBe(code);
    return err as ResearchError;
  }
  throw new Error(`expected a ResearchError "${code}"`);
}

/* ------------------------------------------------------------------------------------------------
 * Clean-up
 * ---------------------------------------------------------------------------------------------- */

afterAll(async () => {
  vi.restoreAllMocks();
  const db = svc();
  const ids = [...reportIds];
  const keys = ids.map((id) => `creator-report:${id}`);
  const jobIds: string[] = [];
  for (let i = 0; i < keys.length; i += 50) {
    const { data } = await db.from("jobs").select("id").in("dedupe_key", keys.slice(i, i + 50));
    jobIds.push(...(data ?? []).map((j) => j.id));
  }
  for (let i = 0; i < removalIds.length; i += 200) await db.from("removal_requests").delete().in("id", removalIds.slice(i, i + 200));
  if (ids.length) await db.from("creator_reports").delete().in("id", ids);
  if (userIds.length) await db.from("creator_reports").delete().in("requested_by", userIds);
  await db.from("creator_reports").delete().like("handle", `${PREFIX}%`);
  // Removes their posts, observations, baselines and ranking entries too.
  await db.from("creators").delete().like("handle_lower", `${PREFIX}%`);
  if (jobIds.length) await db.from("provider_calls").delete().in("job_id", jobIds);
  if (userIds.length) await db.from("provider_calls").delete().in("user_id", userIds);
  if (jobIds.length) await db.from("system_events").delete().in("job_id", jobIds);
  for (const key of keys) await deleteJobs({ dedupePrefix: key });
  if (userIds.length) {
    await deleteJobs({ userIds });
    await db.from("audit_log").delete().in("actor_user_id", userIds);
    const counters = userIds.flatMap((id) => [buckets.usage("grades", id), `verify-bio:user:${id}`]);
    await db.from("rate_limits").delete().in("bucket", counters);
  }
  const visitorBuckets = [...visitorIps].map(visitorReportBucket);
  if (visitorBuckets.length) await db.from("rate_limits").delete().in("bucket", visitorBuckets);
  for (const id of userIds) await db.auth.admin.deleteUser(id);
}, LONG);

/* ------------------------------------------------------------------------------------------------
 * Tests
 * ---------------------------------------------------------------------------------------------- */

describe("creator reports", () => {
  let alice: TestActor;
  let bob: TestActor;
  const first = handleOf("a");
  let aliceReport = "";

  beforeAll(async () => {
    alice = await createActor("alice");
    bob = await createActor("bob");
  }, LONG);

  it(
    "goes from request to a complete, checked report, recording cost and using one report from the allowance",
    async () => {
      timelineCost.set(first, 0.0125);
      gradeCost.set(first, 0.002);
      const started = await request(alice, `@${first.toUpperCase()}`);
      expect(started.reused).toBe(false);
      aliceReport = started.reportId;
      expect(await gradesUsed(alice.userId)).toBe(1);

      // Asking again while it is being prepared returns the same report and uses nothing.
      const again = await request(alice, `https://x.com/${first}`);
      expect(again).toEqual({ reportId: aliceReport, reused: true });
      expect(await gradesUsed(alice.userId)).toBe(1);

      const queued = await getCreatorReport(alice, aliceReport);
      expect(queued?.status).toBe("queued");
      expect(queued?.stage).toBe("Waiting to start");
      expect(queued?.report).toBeNull();

      const drained = await drain(aliceReport);
      expect(drained.done).toBe(1);
      expect(drained.failed).toBe(0);

      const view = await getCreatorReport(alice, aliceReport);
      expect(view?.status).toBe("complete");
      expect(view?.stage).toBeNull();
      const report = CreatorReportSchema.parse(view?.report);
      expect(report.handle.toLowerCase()).toBe(first);
      expect(report.limitations[0]).toBe(PUBLIC_DATA_LIMITATION);
      expect(report.limitations[1]).toMatch(/posts? with a view count published in the last \d+ days/);
      expect(report.stats.posts_measured).toBeGreaterThan(0);
      expect(report.grade === null).toBe(report.score === null);
      expect(report.assessment).not.toBeNull();
      expect(report.top_posts.length).toBeLessThanOrEqual(8);
      for (const item of report.top_posts) expect(["example", "emerging", "discussion"]).toContain(item.role);
      const text = JSON.stringify(view);
      expect(text).not.toContain(alice.userId);
      expect(text).not.toContain(alice.email);
      // Customer-facing sentences written by code never use internal words.
      const wording = JSON.stringify([report.limitations, report.grade_reason, report.dimensions.map((d) => [d.label, d.explanation])]);
      expect(wording).not.toMatch(/grok|xai|model|baseline|outlier|real-time|qualified|verified/i);

      const row = await reportRow(aliceReport);
      expect(Number(row?.cost_usd)).toBeCloseTo(0.0145, 6);
      expect(row?.creator_id).not.toBeNull();
      expect(count(calls.timeline, first)).toBe(1);
      expect(count(calls.grade, first)).toBe(1);

      const { data: ledger } = await svc().from("provider_calls").select("origin, user_id, run_id").eq("user_id", alice.userId);
      expect((ledger ?? []).length).toBeGreaterThanOrEqual(2);
      for (const call of ledger ?? []) {
        expect(call.origin).toBe("user");
        expect(call.run_id).toBeNull();
      }

      const creator = await creatorRow(first);
      const summary = parsePublicGradeSummary(creator?.grade);
      expect(summary).toMatchObject({ grade: report.grade, score: report.score, postsMeasured: report.stats.posts_measured });
      expect(JSON.stringify(creator?.grade)).not.toContain(alice.userId);

      expect(await gradesUsed(alice.userId)).toBe(1);
      const list = await listCreatorReports(alice);
      expect(list.items.find((i) => i.id === aliceReport)).toMatchObject({ status: "complete", grade: report.grade, score: report.score });

      const history = await getCreatorHistory(alice, first);
      expect(history.reports.map((r) => r.reportId)).toEqual([aliceReport]);
      expect(history.changes).toEqual([]);
    },
    LONG,
  );

  it(
    "reuses a fresh report without a new read or allowance, giving another customer their own copy",
    async () => {
      const before = { timeline: count(calls.timeline, first), grade: count(calls.grade, first), profile: count(calls.profile, first) };

      const own = await request(alice, first);
      expect(own).toEqual({ reportId: aliceReport, reused: true });
      expect(await gradesUsed(alice.userId)).toBe(1);

      const copy = await request(bob, first);
      expect(copy.reused).toBe(true);
      expect(copy.reportId).not.toBe(aliceReport);
      expect(await gradesUsed(bob.userId)).toBe(0);

      const row = await reportRow(copy.reportId);
      expect(row?.requested_by).toBe(bob.userId);
      expect(row?.status).toBe("complete");
      expect(Number(row?.cost_usd)).toBe(0);

      const view = await getCreatorReport(bob, copy.reportId);
      expect(view?.status).toBe("complete");
      expect(view?.report?.generated_at).toBe((await getCreatorReport(alice, aliceReport))?.report?.generated_at);

      // A popular report: many newer complete rows for the handle. Bob keeps his one copy instead
      // of getting a new one on every request.
      const source = await reportRow(aliceReport);
      const newer = new Date(Date.parse(source!.completed_at!) + 1000).toISOString();
      const crowd = Array.from({ length: 12 }, () => ({
        handle: first,
        creator_id: source!.creator_id,
        requested_by: null,
        requested_via: "agent",
        status: "complete",
        report: source!.report,
        cost_usd: 0,
        completed_at: newer,
      }));
      const { data: inserted, error: crowdError } = await svc().from("creator_reports").insert(crowd).select("id");
      expect(crowdError).toBeNull();
      for (const r of inserted ?? []) reportIds.add(r.id);
      expect(await request(bob, first)).toEqual({ reportId: copy.reportId, reused: true });
      expect(await request(bob, `@${first}`)).toEqual({ reportId: copy.reportId, reused: true });
      const { count: bobRows } = await svc().from("creator_reports").select("id", { count: "exact", head: true }).eq("requested_by", bob.userId).eq("handle", first);
      expect(bobRows).toBe(1);
      expect(await gradesUsed(bob.userId)).toBe(0);
      expect(count(calls.timeline, first)).toBe(before.timeline);
      expect(count(calls.grade, first)).toBe(before.grade);
      expect(count(calls.profile, first)).toBe(before.profile);
    },
    LONG,
  );

  it(
    "keeps each customer's reports private and exposes nothing about requesters publicly",
    async () => {
      expect(await getCreatorReport(bob, aliceReport)).toBeNull();
      const { data: direct } = await bob.db.from("creator_reports").select("id").eq("id", aliceReport);
      expect(direct ?? []).toEqual([]);
      const bobList = await listCreatorReports(bob);
      expect(bobList.items.map((i) => i.id)).not.toContain(aliceReport);
      const bobHistory = await getCreatorHistory(bob, first);
      expect(bobHistory.reports.map((r) => r.reportId)).not.toContain(aliceReport);
      expect(await getCreatorReport(bob, "not-a-uuid")).toBeNull();

      // Not public until the library says so.
      expect(await getPublicCreator(first)).toBeNull();
      await svc().from("creators").update({ is_public: true }).eq("handle_lower", first);
      const page = await getPublicCreator(`@${first}`);
      expect(page).not.toBeNull();
      expect(page?.handle.toLowerCase()).toBe(first);
      expect(page?.grade).not.toBeNull();
      expect(page?.usual?.sampleSize).toBeGreaterThan(0);
      expect(page?.examples.length).toBeLessThanOrEqual(8);
      for (const item of page?.examples ?? []) expect(item.role).toBe("example");
      const text = JSON.stringify(page);
      for (const secret of [alice.userId, bob.userId, alice.email, bob.email, aliceReport]) expect(text).not.toContain(secret);
      expect(text).not.toMatch(/requested/i);

      const sitemap = await listPublicCreators({ cursor: PREFIX, limit: 50 });
      expect(sitemap.items.map((i) => i.handle.toLowerCase())).toContain(first);

      await svc().from("creators").update({ status: "quarantined" }).eq("handle_lower", first);
      expect(await getPublicCreator(first)).toBeNull();
      await svc().from("creators").update({ status: "active", is_public: false }).eq("handle_lower", first);
      expect(await getPublicCreator(first)).toBeNull();
    },
    LONG,
  );

  it(
    "measures again from the library when the last report is no longer fresh, and shows the customer's history",
    async () => {
      const policy = await getPolicy({ fresh: true });
      const aged = new Date(Date.now() - (policy.cache.gradeFreshHours + 1) * 3_600_000).toISOString();
      await svc().from("creator_reports").update({ completed_at: aged }).eq("handle", first);
      const reads = count(calls.timeline, first);
      const writes = count(calls.grade, first);

      const next = await request(alice, first);
      expect(next.reused).toBe(false);
      expect(next.reportId).not.toBe(aliceReport);
      expect(await gradesUsed(alice.userId)).toBe(2);
      await drain(next.reportId);

      const view = await getCreatorReport(alice, next.reportId);
      expect(view?.status).toBe("complete");
      // The library already held a fresh picture of the account: no new read, one new write-up.
      expect(count(calls.timeline, first)).toBe(reads);
      expect(count(calls.grade, first)).toBe(writes + 1);

      const history = await getCreatorHistory(alice, `@${first}`);
      expect(history.handle).toBe(first);
      expect(history.reports.map((r) => r.reportId)).toEqual([aliceReport, next.reportId]);
      expect(history.changes).toHaveLength(1);
      expect(history.changes[0]).toMatchObject({ fromReportId: aliceReport, toReportId: next.reportId });
      expect(history.followers.length).toBeGreaterThan(0);
      for (const point of history.followers) expect(point.followers).toBeGreaterThan(0);

      const page = await listCreatorReports(alice, { limit: 1 });
      expect(page.items).toHaveLength(1);
      expect(page.items[0].id).toBe(next.reportId);
      expect(page.nextCursor).not.toBeNull();
      const rest = await listCreatorReports(alice, { limit: 10, cursor: page.nextCursor });
      expect(rest.items.map((i) => i.id)).toEqual([aliceReport]);
      expect(rest.nextCursor).toBeNull();
      expect((await getCreatorHistory(alice, "not a handle")).reports).toEqual([]);
    },
    LONG,
  );
});

describe("visitor reports", () => {
  it(
    "limits visitors by address, lets them open their report by its id for a day, and lists it nowhere",
    async () => {
      const policy = await getPolicy({ fresh: true });
      const limit = policy.usage.anonGradesPerDay;
      const ip = `198.51.100.${1 + Math.floor(Math.random() * 250)}`;
      visitorIps.add(ip);
      await svc().from("rate_limits").delete().eq("bucket", visitorReportBucket(ip));

      await expectResearchError(requestCreatorReport(null, { handle: handleOf("v0"), via: "public" }, {}), "unavailable");
      if (limit <= 0) {
        await expectResearchError(request(null, handleOf("v1"), { ip }), "allowance_reached");
        return;
      }

      const handle = handleOf("v1");
      const started = await request(null, handle, { ip });
      expect(started.reused).toBe(false);
      // The same visitor asking again while it runs gets the same report.
      expect(await request(null, handle, { ip })).toEqual({ reportId: started.reportId, reused: true });
      for (let i = 1; i < Math.min(limit, 3); i++) await request(null, handleOf(`v${i + 1}`), { ip });
      if (limit <= 3) await expectResearchError(request(null, handleOf("vx"), { ip }), "allowance_reached");

      const drained = await drainJobs({ match: (job) => [...reportIds].some((id) => job.dedupe_key === `creator-report:${id}`) });
      expect(drained.failed).toBe(0);

      const view = await getCreatorReport(null, started.reportId);
      expect(view?.status).toBe("complete");
      CreatorReportSchema.parse(view?.report);
      const row = await reportRow(started.reportId);
      expect(row?.requested_by).toBeNull();
      expect(row?.requested_via).toBe("public");
      expect(JSON.stringify(view)).not.toContain(ip);

      const tomorrow = new Date(Date.now() + 25 * 3_600_000);
      expect(await getCreatorReport(null, started.reportId, { now: tomorrow })).toBeNull();

      const someone = await createActor("visitor-check");
      expect((await listCreatorReports(someone)).items).toEqual([]);
      expect((await allRankings()).map((r) => r.handle.toLowerCase())).not.toContain(handle);

      // A second visitor gets the fresh report as a copy, at no cost and without a new read.
      const otherIp = `198.51.100.${1 + ((Number(ip.split(".")[3]) + 1) % 250)}`;
      visitorIps.add(otherIp);
      const reads = count(calls.timeline, handle);
      const copy = await request(null, handle, { ip: otherIp });
      expect(copy.reused).toBe(true);
      expect(count(calls.timeline, handle)).toBe(reads);
    },
    LONG,
  );
});

describe("reports that cannot be finished as planned", () => {
  it(
    "fails an unknown account with a clear message and gives the report back",
    async () => {
      const carol = await createActor("carol");
      const handle = handleOf("u");
      unusableTimeline.add(handle);
      const started = await request(carol, handle);
      expect(await gradesUsed(carol.userId)).toBe(1);
      await drain(started.reportId);

      const view = await getCreatorReport(carol, started.reportId);
      expect(view?.status).toBe("failed");
      expect(view?.error).toBe(notFoundMessage(handle));
      expect(view?.report).toBeNull();
      expect(await gradesUsed(carol.userId)).toBe(0);
      expect(count(calls.grade, handle)).toBe(0);
      expect(count(calls.timeline, handle)).toBe(1);
    },
    LONG,
  );

  it(
    "completes without the written assessment when writing fails on the last attempt, without reading the account again",
    async () => {
      const dave = await createActor("dave");
      const handle = handleOf("w");
      failingGrade.add(handle);
      const started = await request(dave, handle);
      const drained = await drain(started.reportId);
      expect(drained.retried).toBe(2);
      expect(drained.done).toBe(1);

      const view = await getCreatorReport(dave, started.reportId);
      expect(view?.status).toBe("complete");
      expect(view?.report?.assessment).toBeNull();
      expect(view?.report?.limitations).toContain(WORDING_UNAVAILABLE);
      expect(view?.report?.limitations[0]).toBe(PUBLIC_DATA_LIMITATION);
      expect(count(calls.timeline, handle)).toBe(1);
      expect(count(calls.grade, handle)).toBe(3);
      expect(await gradesUsed(dave.userId)).toBe(1);
    },
    LONG,
  );

  it(
    "settles a report whose job ended without finishing it: shown as failed, report given back, and a new request starts afresh",
    async () => {
      const fay = await createActor("fay");
      const handle = handleOf("s");
      const started = await request(fay, handle);
      expect(await gradesUsed(fay.userId)).toBe(1);
      await svc()
        .from("creator_reports")
        .update({ created_at: new Date(Date.now() - 10 * 60_000).toISOString() })
        .eq("id", started.reportId);

      // While its job is live, an old report is left alone.
      expect((await getCreatorReport(fay, started.reportId))?.status).toBe("queued");
      expect(await request(fay, handle)).toEqual({ reportId: started.reportId, reused: true });
      expect(await gradesUsed(fay.userId)).toBe(1);

      // The job ran out of attempts while no worker could finish it: the queue parked it.
      await svc().from("jobs").update({ status: "dead" }).eq("dedupe_key", `creator-report:${started.reportId}`);
      const listed = await listCreatorReports(fay);
      expect(listed.items.find((i) => i.id === started.reportId)?.status).toBe("failed");
      expect(await gradesUsed(fay.userId)).toBe(0);
      const view = await getCreatorReport(fay, started.reportId);
      expect(view?.status).toBe("failed");
      expect(view?.error).toMatch(/doesn't count towards today's reports/);
      // Settled once: no second refund.
      expect((await getCreatorReport(fay, started.reportId))?.status).toBe("failed");
      expect(await gradesUsed(fay.userId)).toBe(0);

      const again = await request(fay, handle);
      expect(again.reused).toBe(false);
      expect(again.reportId).not.toBe(started.reportId);
      expect(await gradesUsed(fay.userId)).toBe(1);
      await drain(again.reportId);
      expect((await getCreatorReport(fay, again.reportId))?.status).toBe("complete");
    },
    LONG,
  );

  it(
    "is idempotent: running the same report twice completes it once with one read",
    async () => {
      const erin = await createActor("erin");
      const handle = handleOf("i");
      const started = await request(erin, handle);
      const { data: job } = await svc().from("jobs").select("id, max_attempts").eq("dedupe_key", `creator-report:${started.reportId}`).single();
      expect(job).not.toBeNull();
      const policy = await getPolicy({ fresh: true });
      const ctx = (): JobContext => ({
        job: { id: job!.id, kind: "creator.report", attempts: 1, maxAttempts: job!.max_attempts, runId: null, userId: erin.userId, lens: null, background: false, paid: true },
        policy,
        signal: new AbortController().signal,
        remainingMs: () => 240_000,
        extendLease: async () => {},
        isLastAttempt: false,
      });

      const results = await Promise.all([runCreatorReport(started.reportId, ctx()), runCreatorReport(started.reportId, ctx())]);
      expect(results.filter((r) => r.status === "complete")).toHaveLength(1);
      expect(results.filter((r) => r.status === "skipped")).toHaveLength(1);

      // The queued job itself now finds the report finished.
      const drained = await drain(started.reportId);
      expect(drained.done).toBe(1);
      expect(await runCreatorReport(started.reportId, ctx())).toEqual({ status: "skipped", reason: "complete" });

      expect(count(calls.timeline, handle)).toBe(1);
      expect(count(calls.grade, handle)).toBe(1);
      const { count: rows } = await svc().from("creator_reports").select("id", { count: "exact", head: true }).eq("handle", handle).eq("status", "complete");
      expect(rows).toBe(1);
      expect(await gradesUsed(erin.userId)).toBe(1);
    },
    LONG,
  );
});

describe("rankings", () => {
  it("builds personal, stable codes and matches them only as a whole word", async () => {
    const code = verificationCode("00000000-0000-4000-8000-000000000001", "Someone");
    expect(code).toMatch(new RegExp(`^LI-[${VERIFICATION_ALPHABET}]{8}$`));
    expect(verificationCode("00000000-0000-4000-8000-000000000001", "@someone")).toBe(code);
    expect(verificationCode("00000000-0000-4000-8000-000000000002", "someone")).not.toBe(code);
    expect(verificationCode("00000000-0000-4000-8000-000000000001", "someone2")).not.toBe(code);
    expect(bioContainsCode(`Writer. ${code} | links below`, code)).toBe(true);
    expect(bioContainsCode(`writer ${code.toLowerCase()}`, code)).toBe(true);
    expect(bioContainsCode(`${code}X`, code)).toBe(false);
    expect(bioContainsCode(`X${code}`, code)).toBe(false);
    expect(bioContainsCode(null, code)).toBe(false);
  });

  it(
    "lists an account only with the code in its bio, keeps it in step with its report, and lets only the submitter take it out",
    async () => {
      const rita = await createActor("rita");
      const sam = await createActor("sam");
      const handle = handleOf("r");

      const start = await startVerification(rita, `@${handle}`);
      expect(start.handle).toBe(handle);
      expect(start.code).toBe(verificationCode(rita.userId, handle));
      expect(start.instructions).toContain(start.code);
      expect(start.instructions).not.toMatch(/verified/i);

      // Wrong code: nothing changes.
      bios.set(handle, "Writer. LI-ZZZZZZZZ");
      const wrong = await confirmVerification(rita, handle);
      expect(wrong.listed).toBe(false);
      expect(wrong.message).toContain(start.code);
      const creator = await creatorRow(handle);
      expect(creator).not.toBeNull();
      const { data: none } = await svc().from("ranking_entries").select("creator_id").eq("creator_id", creator!.id);
      expect(none ?? []).toEqual([]);

      // Right code (any case): listed, and a report is started because there is none yet.
      bios.set(handle, `Writer. ${start.code.toLowerCase()} — links below`);
      const right = await confirmVerification(rita, handle);
      expect(right.listed).toBe(true);
      expect(right.message).not.toMatch(/verified/i);
      expect(right.message).toMatch(/edit that bio/);
      expect(right.reportId).not.toBeNull();
      reportIds.add(right.reportId!);
      expect((await allRankings()).map((r) => r.handle.toLowerCase())).not.toContain(handle);

      await drain(right.reportId!);
      const report = await getCreatorReport(rita, right.reportId!);
      expect(report?.status).toBe("complete");
      const grade = report?.report?.grade ?? null;
      expect(grade).not.toBeNull();
      const listed = (await allRankings()).find((r) => r.handle.toLowerCase() === handle);
      expect(listed).toMatchObject({ grade, score: report?.report?.score });
      expect(JSON.stringify(listed)).not.toContain(rita.userId);

      // Three checks a day.
      bios.set(handle, "Writer.");
      expect((await confirmVerification(rita, handle)).listed).toBe(false);
      await expectResearchError(confirmVerification(rita, handle), "allowance_reached");
      // Still listed: a failed check never removes anything.
      expect((await allRankings()).map((r) => r.handle.toLowerCase())).toContain(handle);

      // Accounts set aside or under a removal request disappear.
      await svc().from("creators").update({ status: "quarantined" }).eq("id", creator!.id);
      expect((await allRankings()).map((r) => r.handle.toLowerCase())).not.toContain(handle);
      await svc().from("creators").update({ status: "active" }).eq("id", creator!.id);
      expect((await allRankings()).map((r) => r.handle.toLowerCase())).toContain(handle);

      const { data: removal } = await svc().from("removal_requests").insert({ kind: "creator", reference: `https://x.com/${handle.toUpperCase()}`, status: "open" }).select("id").single();
      removalIds.push(removal!.id);
      expect((await allRankings()).map((r) => r.handle.toLowerCase())).not.toContain(handle);
      await svc().from("removal_requests").delete().eq("id", removal!.id);
      expect((await allRankings()).map((r) => r.handle.toLowerCase())).toContain(handle);

      // Many other requests whose reference contains this handle never hide the one that names it,
      // whether it is stored as "@handle" or as a profile link.
      const decoys = Array.from({ length: 1100 }, (_, i) => ({ kind: "creator", reference: `@${handle}${i}`, status: "open" }));
      const { data: decoyRows, error: decoyError } = await svc().from("removal_requests").insert(decoys).select("id");
      expect(decoyError).toBeNull();
      removalIds.push(...(decoyRows ?? []).map((r) => r.id));
      expect((await allRankings()).map((r) => r.handle.toLowerCase())).toContain(handle);
      for (const reference of [`@${handle}`, `https://x.com/${handle}`]) {
        const { data: named } = await svc().from("removal_requests").insert({ kind: "creator", reference, status: "open" }).select("id").single();
        removalIds.push(named!.id);
        expect((await allRankings()).map((r) => r.handle.toLowerCase())).not.toContain(handle);
        await svc().from("removal_requests").delete().eq("id", named!.id);
      }
      for (let i = 0; i < removalIds.length; i += 200) await svc().from("removal_requests").delete().in("id", removalIds.slice(i, i + 200));
      removalIds.length = 0;
      expect((await allRankings()).map((r) => r.handle.toLowerCase())).toContain(handle);

      // Only the customer who listed it can take it out.
      await expectResearchError(leaveRankings(sam, handle), "not_found");
      expect((await allRankings()).map((r) => r.handle.toLowerCase())).toContain(handle);
      expect(await listMyRankings(sam)).toEqual([]);
      expect(await leaveRankings(rita, `@${handle}`)).toEqual({ handle: expect.any(String), removed: true });
      expect((await allRankings()).map((r) => r.handle.toLowerCase())).not.toContain(handle);
      const mine = await listMyRankings(rita);
      expect(mine.find((m) => m.handle.toLowerCase() === handle)?.status).toBe("removed");
      await expectResearchError(leaveRankings(rita, handle), "not_found");
    },
    LONG,
  );
});
