import { randomUUID } from "node:crypto";
import { notFound } from "next/navigation";
import { refresh } from "next/cache";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as actions from "@/app/admin/actions";
import { listAgents, runAgentNow, setAgentEnabled, setAgentInterval, setAgentPaused } from "@/lib/admin/agents";
import { perUnit, scaleSpend } from "@/lib/admin/cost-math";
import { PRESET_KEYS, applyPresetAsOperator, getControls, pausesInForce, savePolicySection, setPause } from "@/lib/admin/controls";
import { getCostReport } from "@/lib/admin/costs";
import { grantAllowance, listCustomers } from "@/lib/admin/customers";
import { REMOVAL_STATUS_REASON, decideRemovalRequest, getData, releaseHold, releaseQuarantinedPost, setTopicActive } from "@/lib/admin/data";
import { AdminNotFoundError } from "@/lib/admin/guard";
import { clearProviderKeyCache, getHealth, providerKeyStatus, recheckProviderKey } from "@/lib/admin/health";
import { OPS_KEYS, readHeartbeats, recordHeartbeat } from "@/lib/admin/heartbeat";
import { loadHolds } from "@/lib/admin/holds";
import { getOverview } from "@/lib/admin/overview";
import { getQueue, retryJob, stopRun } from "@/lib/admin/queue";
import { IDLE_RESULT, type ActionResult, type CostLine } from "@/lib/admin/types";
import { requireAdmin, type Actor } from "@/lib/auth/actor";
import { confirmVerification } from "@/lib/creators/verify";
import { agentTickKey, runSchedulerTick } from "@/lib/jobs";
import { holdFilters } from "@/lib/jobs/policy";
import { ALLOWANCE_KINDS, buckets, takeLimit } from "@/lib/limits";
import { ResearchError } from "@/lib/research/errors";
import { PRESETS, PRESET_AGENT_INTERVALS, applyPolicyPatch, resolvePolicy, type Policy } from "@/lib/settings/policy";
import { applyPreset, clearPolicyCache, getPolicy, patchPolicy } from "@/lib/settings/store";
import type { Json, Tables } from "@/lib/supabase/database.types";
import { svc } from "@/lib/supabase/service";
import { checkProviderKey } from "@/lib/xai";

/**
 * The operator console's data layer and server actions against the local database.
 *
 * The database is shared with every other integration test, so:
 *   - every row this file creates is its own (names and keys carry a random suffix) and only those
 *     rows are removed afterwards; nothing is truncated and no global count is relied on;
 *   - no worker and no unrestricted scheduler tick runs here. Pauses are checked with the same
 *     hold filters the worker's claim uses, applied to this file's own jobs, and the scheduler only
 *     ever sees this file's own agents (`onlyAgents`) in the year 2090;
 *   - jobs this file queues either wait until 2090, or carry the lens of an agent of this file that
 *     is paused, so no real worker can take them;
 *   - the pause switches and policy sections are changed on an in-memory policy (the settings
 *     store is wrapped). Only the preset test changes the stored policy, briefly, and puts it back;
 *   - the Grok key check is replaced: nothing here calls xAI.
 */

vi.mock("@/lib/settings/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/settings/store")>();
  return { ...actual, getPolicy: vi.fn(actual.getPolicy), patchPolicy: vi.fn(actual.patchPolicy), applyPreset: vi.fn(actual.applyPreset) };
});

vi.mock("@/lib/auth/actor", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/actor")>();
  return { ...actual, requireAdmin: vi.fn(actual.requireAdmin) };
});

vi.mock("@/lib/xai", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/xai")>();
  return { ...actual, checkProviderKey: vi.fn(async () => ({ ok: true, detail: "Answered by tests/integration/admin.test.ts" })) };
});

vi.mock("next/cache", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/cache")>();
  return { ...actual, refresh: vi.fn() };
});

vi.mock("next/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/server")>();
  return { ...actual, after: vi.fn() };
});

type SettingsRow = Tables<"settings">;
type PatchArg = Parameters<typeof patchPolicy>[0];

const db = svc();
const suffix = randomUUID().slice(0, 8);
const KEY = `it-admin-${suffix}`;
const PRIVATE = `PRIVATE-${suffix}`;
const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
/** Scheduler and key-check tests live in 2090: nothing real is due or cached there. */
const FUTURE = Date.UTC(2090, 0, 1, 12, 0, 0);
/** Cost tests use the 20th of a random month in a random year that nobody else writes to. */
const COST_NOW = new Date(Date.UTC(2093 + Math.floor(Math.random() * 6), Math.floor(Math.random() * 12), 20, 12, 0, 0));

const realGetPolicy = vi.mocked(getPolicy).getMockImplementation() ?? getPolicy;
const realPatchPolicy = vi.mocked(patchPolicy).getMockImplementation() ?? patchPolicy;
const realRequireAdmin = vi.mocked(requireAdmin).getMockImplementation() ?? requireAdmin;
const realApplyPreset = vi.mocked(applyPreset).getMockImplementation() ?? applyPreset;

const ADMIN_ID = randomUUID();
const admin: Actor = { userId: ADMIN_ID, email: `${KEY}-operator@example.test`, emailVerified: true, isAdmin: true, via: "session", scopes: ["*"], db };

/* ------------------------------------------------------------------------------------------------
 * Fixtures (all this file's own)
 * ---------------------------------------------------------------------------------------------- */

const agentKey = (label: string) => `${KEY}-${label}`;
const HOLD = agentKey("hold"); // paused for the whole file: jobs with this lens are never claimed
const RUN_FREE = agentKey("run-free");
const RUN_PAID = agentKey("run-paid");
const SCHED_FREE = agentKey("sched-free");
const SCHED_PAID = agentKey("sched-paid");
const LENS = agentKey("lens");
const MY_AGENTS = [HOLD, RUN_FREE, RUN_PAID, SCHED_FREE, SCHED_PAID, LENS];

const MODEL = `it-model-${suffix}`;
const OP_CUSTOMER = `it-op-customer-${suffix}`;
const OP_BACKGROUND = `it-op-background-${suffix}`;
const COST_LENS = `it-lens-${suffix}`;
const TOPIC_NAME = `Admin test topic ${suffix}`;

const fx = {
  userId: "",
  email: `${KEY}-customer@example.test`,
  topicId: "",
  mergedTopicId: "",
  creatorId: "",
  postId: "",
  removalId: "", // an open request for the quarantined post (decided "remove" by the data tests)
  rejectRemovalId: "", // an open request for a creator (decided "reject")
  removedCreatorId: "", // a creator removed from the library
  heldPostId: "", // a quarantined post of that creator
  runId: "", // a completed customer run (costs)
  sweepRunId: "", // a completed background sweep (costs)
  liveRunId: "", // a queued customer run (stopped by an operator)
  liveJobId: "", // its job, waiting until 2090
  deadJobId: "", // a dead background job, held by HOLD once retried
};

const myJobs = new Set<string>();
let storedPolicyBefore: SettingsRow | null = null;
const opsBefore = new Map<string, SettingsRow | null>();

function check<T>(result: { data: T; error: { message: string } | null }, what: string): NonNullable<T> {
  if (result.error) throw new Error(`${what}: ${result.error.message}`);
  if (result.data === null || result.data === undefined) throw new Error(`${what}: no data`);
  return result.data;
}

async function settingsRow(key: string): Promise<SettingsRow | null> {
  const { data, error } = await db.from("settings").select("*").eq("key", key).maybeSingle();
  expect(error).toBeNull();
  return data;
}

async function putBackSetting(key: string, before: SettingsRow | null): Promise<void> {
  if (before) await db.from("settings").upsert(before);
  else await db.from("settings").delete().eq("key", key);
}

async function addAgent(key: string, fields: Partial<Tables<"agents">> = {}): Promise<void> {
  const { error } = await db.from("agents").insert({
    key,
    name: `Admin test agent ${key.slice(KEY.length + 1)}`,
    description: "Created by tests/integration/admin.test.ts",
    category: "system",
    sort: 9100,
    paid: false,
    next_run_at: "2099-01-01T00:00:00.000Z",
    ...fields,
  });
  expect(error).toBeNull();
}

async function agentRow(key: string): Promise<Tables<"agents">> {
  return check(await db.from("agents").select("*").eq("key", key).single(), `agent ${key}`);
}

async function jobRow(id: string): Promise<Tables<"jobs">> {
  return check(await db.from("jobs").select("*").eq("id", id).single(), `job ${id}`);
}

async function insertJob(fields: Partial<Tables<"jobs">>): Promise<string> {
  const payload: Json = { template: `${KEY}-mail`, userId: null, to: null, data: { note: `${PRIVATE}-payload` } };
  const row = check(
    await db
      .from("jobs")
      .insert({ kind: "email.send", payload, run_at: new Date(FUTURE).toISOString(), ...fields })
      .select("id")
      .single(),
    "insert a job",
  );
  myJobs.add(row.id);
  return row.id;
}

async function tickJobs(keys: string[]): Promise<Tables<"jobs">[]> {
  const { data, error } = await db.from("jobs").select("*").in("dedupe_key", keys.map(agentTickKey));
  expect(error).toBeNull();
  return data ?? [];
}

async function deleteTickJobs(keys: string[]): Promise<void> {
  await db.from("jobs").delete().in("dedupe_key", keys.map(agentTickKey));
}

/** Today's counter of one of the customer's allowances (0 when there is none). */
async function usageCount(kind: (typeof ALLOWANCE_KINDS)[number]): Promise<number> {
  const dayStart = new Date(Math.floor(Date.now() / DAY) * DAY).toISOString();
  const { data, error } = await db.from("rate_limits").select("count").eq("bucket", buckets.usage(kind, fx.userId)).eq("window_start", dayStart).maybeSingle();
  expect(error).toBeNull();
  return data?.count ?? 0;
}

async function myAuditActions(): Promise<string[]> {
  const { data, error } = await db.from("audit_log").select("action").eq("actor_user_id", ADMIN_ID).order("id", { ascending: true });
  expect(error).toBeNull();
  return (data ?? []).map((r) => r.action);
}

function form(fields: Record<string, string>): FormData {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) data.set(name, value);
  return data;
}

/** A form reader for a policy section, as the browser would submit it. */
function sectionForm(values: Record<string, string>): (name: string) => string | null {
  return (name) => values[name] ?? null;
}

/* ------------------------------------------------------------------------------------------------
 * The policy the console and the scheduler see
 * ---------------------------------------------------------------------------------------------- */

let memory: Policy = resolvePolicy(null);

/** Console, scheduler and holds read and change an in-memory policy instead of the stored one. */
function useMemoryPolicy(start: Policy = resolvePolicy(null)): void {
  memory = start;
  vi.mocked(getPolicy).mockImplementation(async () => memory);
  vi.mocked(patchPolicy).mockImplementation(async (patch: PatchArg) => {
    memory = applyPolicyPatch(memory, { ...patch, preset: patch.preset ?? "custom" });
    return memory;
  });
}

function useStoredPolicy(): void {
  vi.mocked(getPolicy).mockImplementation(realGetPolicy);
  vi.mocked(patchPolicy).mockImplementation(realPatchPolicy);
}

/** Which of these jobs the next claim could take, under the holds in force now. */
async function claimable(ids: string[]): Promise<string[]> {
  const holds = await loadHolds(await getPolicy());
  let query = db.from("jobs").select("id").in("id", ids);
  for (const filter of holdFilters(holds)) query = query.or(filter);
  const { data, error } = await query;
  expect(error).toBeNull();
  return (data ?? []).map((r) => r.id).sort();
}

/* ------------------------------------------------------------------------------------------------
 * Setup and clean-up
 * ---------------------------------------------------------------------------------------------- */

beforeAll(async () => {
  storedPolicyBefore = await settingsRow("policy");
  for (const key of Object.values(OPS_KEYS)) opsBefore.set(key, await settingsRow(key));
  clearProviderKeyCache();

  // A customer with private text in their profile and their research.
  const created = await db.auth.admin.createUser({ email: fx.email, password: `Pw-${randomUUID()}`, email_confirm: true });
  if (created.error || !created.data.user) throw new Error(`could not create the test customer: ${created.error?.message ?? "no user"}`);
  fx.userId = created.data.user.id;
  check(
    await db
      .from("profiles")
      .insert({ user_id: fx.userId, business_context: `${PRIVATE}-context`, focus: { note: `${PRIVATE}-focus` }, onboarding_status: "completed" })
      .select("user_id")
      .single(),
    "insert the profile",
  );

  await addAgent(HOLD, { paused: true });
  await addAgent(RUN_FREE);
  await addAgent(RUN_PAID, { paid: true, last_run_at: "2089-06-01T00:00:00.000Z" });
  await addAgent(SCHED_FREE, { next_run_at: "2089-12-31T23:00:00.000Z", interval_minutes: 60 });
  await addAgent(SCHED_PAID, { paid: true, next_run_at: "2089-12-31T23:00:00.000Z", interval_minutes: 60 });
  await addAgent(LENS, { paid: true });

  fx.topicId = check(await db.from("topics").insert({ slug: `admin-it-${suffix}`, name: TOPIC_NAME, status: "candidate" }).select("id").single(), "insert a topic").id;
  fx.mergedTopicId = check(
    await db.from("topics").insert({ slug: `admin-it-merged-${suffix}`, name: `${TOPIC_NAME} (merged)`, status: "merged" }).select("id").single(),
    "insert a merged topic",
  ).id;

  fx.creatorId = check(await db.from("creators").insert({ handle: `ait${suffix}` }).select("id").single(), "insert a creator").id;
  const postId = `9${Array.from({ length: 18 }, () => Math.floor(Math.random() * 10)).join("")}`;
  fx.postId = check(
    await db
      .from("posts")
      .insert({
        platform_post_id: postId,
        creator_id: fx.creatorId,
        url: `https://x.com/ait${suffix}/status/${postId}`,
        posted_at: new Date().toISOString(),
        status: "quarantined",
        status_reason: "admin test: waiting for a check",
        updated_at: new Date(FUTURE).toISOString(),
      })
      .select("id")
      .single(),
    "insert a quarantined post",
  ).id;
  fx.removalId = check(
    await db
      .from("removal_requests")
      .insert({ kind: "post", reference: `https://x.com/i/status/${postId}`, requester_email: `${KEY}-requester@example.test`, reason: "admin test", created_at: new Date(FUTURE).toISOString() })
      .select("id")
      .single(),
    "insert a removal request",
  ).id;
  fx.rejectRemovalId = check(
    await db
      .from("removal_requests")
      .insert({ kind: "creator", reference: `@aitr${suffix}`, requester_email: `${KEY}-requester2@example.test`, reason: "admin test", created_at: new Date(FUTURE).toISOString() })
      .select("id")
      .single(),
    "insert a creator removal request",
  ).id;
  fx.removedCreatorId = check(await db.from("creators").insert({ handle: `aitx${suffix}`, status: "removed", status_reason: "admin test" }).select("id").single(), "insert a removed creator").id;
  const heldId = `8${Array.from({ length: 18 }, () => Math.floor(Math.random() * 10)).join("")}`;
  fx.heldPostId = check(
    await db
      .from("posts")
      .insert({
        platform_post_id: heldId,
        creator_id: fx.removedCreatorId,
        url: `https://x.com/aitx${suffix}/status/${heldId}`,
        posted_at: new Date().toISOString(),
        status: "quarantined",
        status_reason: "admin test: integrity check",
      })
      .select("id")
      .single(),
    "insert a quarantined post of a removed creator",
  ).id;

  fx.runId = check(
    await db
      .from("research_runs")
      .insert({
        user_id: fx.userId,
        origin: "user",
        question: `${PRIVATE}-question`,
        brief: { focus: `${PRIVATE}-brief` },
        status: "complete",
        phase: "done",
        completed_at: new Date(COST_NOW.getTime() - HOUR).toISOString(),
      })
      .select("id")
      .single(),
    "insert a completed customer run",
  ).id;
  fx.sweepRunId = check(
    await db
      .from("research_runs")
      .insert({ origin: "agent", topic_id: fx.topicId, question: `Background sweep of ${TOPIC_NAME}`, status: "complete", phase: "done", completed_at: new Date(COST_NOW.getTime() - DAY).toISOString() })
      .select("id")
      .single(),
    "insert a completed sweep",
  ).id;
  fx.liveRunId = check(
    await db.from("research_runs").insert({ user_id: fx.userId, origin: "user", question: `${PRIVATE}-live-question`, status: "queued" }).select("id").single(),
    "insert a live customer run",
  ).id;
  fx.liveJobId = await insertJob({ run_id: fx.liveRunId, user_id: fx.userId, background: false });
  fx.deadJobId = await insertJob({
    status: "dead",
    background: true,
    paid: false,
    lens: HOLD,
    attempts: 3,
    max_attempts: 3,
    error: "ProviderError: the provider timed out",
    finished_at: new Date(FUTURE).toISOString(),
    updated_at: new Date(FUTURE).toISOString(),
  });

  // The provider ledger of the cost tests: 7 requests over 30 days of COST_NOW's window.
  const at = (daysAgo: number) => new Date(COST_NOW.getTime() - daysAgo * DAY - HOUR).toISOString();
  const base = { model: MODEL, provider: "xai" };
  const { error: ledgerError } = await db.from("provider_calls").insert([
    { ...base, created_at: at(0), operation: OP_CUSTOMER, origin: "user", user_id: fx.userId, run_id: fx.runId, status: "ok", cost_usd: 0.5, cost_source: "provider_reported", new_posts: 4, duplicate_posts: 1, new_creators: 2 },
    { ...base, created_at: at(0), operation: OP_CUSTOMER, origin: "user", user_id: fx.userId, run_id: fx.runId, status: "ok", cost_usd: 0.25, cost_source: "estimated" },
    { ...base, created_at: at(1), operation: OP_BACKGROUND, origin: "agent", lens: COST_LENS, run_id: fx.sweepRunId, status: "ok", cost_usd: 0.125, cost_source: "provider_reported", new_posts: 2 },
    { ...base, created_at: at(2), operation: OP_BACKGROUND, origin: "agent", status: "error", error_code: "timeout", cost_usd: 0.0625, cost_source: "estimated" },
    { ...base, created_at: at(3), operation: OP_BACKGROUND, origin: "system", status: "error", error_code: "auth", cost_usd: null, cost_source: "unknown" },
    { ...base, created_at: at(10), operation: OP_CUSTOMER, origin: "api", user_id: fx.userId, status: "ok", cost_usd: 1, cost_source: "provider_reported" },
    { ...base, created_at: at(25), operation: OP_CUSTOMER, origin: "user", user_id: fx.userId, status: "ok", cost_usd: 2, cost_source: "provider_reported" },
  ]);
  expect(ledgerError).toBeNull();
  const { error: searchError } = await db.from("run_searches").insert([
    ...Array.from({ length: 3 }, () => ({ run_id: fx.runId, angle: {}, status: "reused", created_at: at(0) })),
    { run_id: fx.runId, angle: {}, status: "done", created_at: at(0) },
  ]);
  expect(searchError).toBeNull();
});

afterAll(async () => {
  useStoredPolicy();
  vi.mocked(requireAdmin).mockImplementation(realRequireAdmin);
  clearPolicyCache();
  clearProviderKeyCache();
  for (const [key, before] of opsBefore) await putBackSetting(key, before);

  await db.from("provider_calls").delete().eq("model", MODEL);
  if (myJobs.size > 0) await db.from("jobs").delete().in("id", [...myJobs]);
  await deleteTickJobs(MY_AGENTS);
  await db.from("agent_runs").delete().in("agent", MY_AGENTS);
  await db.from("agents").delete().in("key", MY_AGENTS);
  const runIds = [fx.runId, fx.sweepRunId, fx.liveRunId].filter(Boolean);
  if (runIds.length > 0) await db.from("research_runs").delete().in("id", runIds);
  const removalIds = [fx.removalId, fx.rejectRemovalId].filter(Boolean);
  if (removalIds.length > 0) await db.from("removal_requests").delete().in("id", removalIds);
  const postIds = [fx.postId, fx.heldPostId].filter(Boolean);
  // The removal of this file's post is logged by the library (post_quarantined).
  for (const id of postIds) await db.from("system_events").delete().eq("code", "post_quarantined").contains("detail", { postId: id });
  if (postIds.length > 0) await db.from("posts").delete().in("id", postIds);
  const creatorIds = [fx.creatorId, fx.removedCreatorId].filter(Boolean);
  if (creatorIds.length > 0) await db.from("creators").delete().in("id", creatorIds);
  const topicIds = [fx.topicId, fx.mergedTopicId].filter(Boolean);
  if (topicIds.length > 0) await db.from("topics").delete().in("id", topicIds);
  await db.from("audit_log").delete().eq("actor_user_id", ADMIN_ID);
  if (fx.userId) {
    await db.from("rate_limits").delete().in("bucket", ALLOWANCE_KINDS.map((kind) => buckets.usage(kind, fx.userId)));
    await db.auth.admin.deleteUser(fx.userId);
  }
});

beforeEach(() => {
  useMemoryPolicy();
  vi.mocked(patchPolicy).mockClear();
  vi.mocked(applyPreset).mockClear();
  vi.mocked(checkProviderKey).mockClear();
  vi.mocked(refresh).mockClear();
  vi.mocked(requireAdmin).mockImplementation(realRequireAdmin);
});

/* ------------------------------------------------------------------------------------------------
 * Only operators get anything
 * ---------------------------------------------------------------------------------------------- */

const outsiders: [string, () => Actor | null][] = [
  ["nobody signed in", () => null],
  ["a customer", () => ({ ...admin, userId: fx.userId, email: fx.email, isAdmin: false })],
  ["an operator's API key", () => ({ ...admin, via: "api_key", scopes: ["research"] })],
  ["an operator whose email is not confirmed", () => ({ ...admin, emailVerified: false })],
];

const consoleCalls: [string, (actor: Actor | null) => Promise<unknown>][] = [
  ["getOverview", (a) => getOverview(a, new Date())],
  ["getCostReport", (a) => getCostReport(a, COST_NOW)],
  ["getControls", (a) => getControls(a, new Date())],
  ["listAgents", (a) => listAgents(a, new Date())],
  ["getQueue", (a) => getQueue(a, new Date())],
  ["listCustomers", (a) => listCustomers(a, new Date(), 1)],
  ["getData", (a) => getData(a, new Date())],
  ["getHealth", (a) => getHealth(a, new Date())],
  ["applyPresetAsOperator", (a) => applyPresetAsOperator(a, "growth", new Date())],
  ["setPause", (a) => setPause(a, "allBackground", true)],
  ["savePolicySection", (a) => savePolicySection(a, "email", sectionForm({ "email.digestHourUtc": "3", "email.alertsPerDay": "2" }))],
  ["setAgentPaused", (a) => setAgentPaused(a, RUN_FREE, true, new Date())],
  ["setAgentEnabled", (a) => setAgentEnabled(a, RUN_FREE, false, new Date())],
  ["setAgentInterval", (a) => setAgentInterval(a, RUN_FREE, 45, new Date())],
  ["runAgentNow", (a) => runAgentNow(a, RUN_FREE, new Date())],
  ["retryJob", (a) => retryJob(a, fx.deadJobId)],
  ["stopRun", (a) => stopRun(a, fx.liveRunId, new Date())],
  ["grantAllowance", (a) => grantAllowance(a, { userId: fx.userId, kind: "research", amount: 5 }, new Date())],
  ["setTopicActive", (a) => setTopicActive(a, fx.topicId, true, new Date())],
  ["releaseQuarantinedPost", (a) => releaseQuarantinedPost(a, fx.postId, new Date())],
  ["decideRemovalRequest", (a) => decideRemovalRequest(a, fx.removalId, "remove", new Date())],
  ["recheckProviderKey", (a) => recheckProviderKey(a, new Date(FUTURE))],
];

type ConsoleAction = (previous: ActionResult, formData: FormData) => Promise<ActionResult>;

const consoleActions: [string, ConsoleAction, () => Record<string, string>][] = [
  ["applyPresetAction", actions.applyPresetAction, () => ({ preset: "growth" })],
  ["setPauseAction", actions.setPauseAction, () => ({ pause: "allBackground", value: "on" })],
  ["savePolicySectionAction", actions.savePolicySectionAction, () => ({ section: "email", "email.digestHourUtc": "3", "email.alertsPerDay": "2" })],
  ["setAgentPausedAction", actions.setAgentPausedAction, () => ({ agent: RUN_FREE, paused: "1" })],
  ["setAgentEnabledAction", actions.setAgentEnabledAction, () => ({ agent: RUN_FREE, enabled: "0" })],
  ["setAgentIntervalAction", actions.setAgentIntervalAction, () => ({ agent: RUN_FREE, minutes: "45" })],
  ["runAgentNowAction", actions.runAgentNowAction, () => ({ agent: RUN_FREE })],
  ["retryJobAction", actions.retryJobAction, () => ({ jobId: fx.deadJobId })],
  ["stopRunAction", actions.stopRunAction, () => ({ runId: fx.liveRunId })],
  ["grantAllowanceAction", actions.grantAllowanceAction, () => ({ userId: fx.userId, kind: "research", amount: "5" })],
  ["setTopicActiveAction", actions.setTopicActiveAction, () => ({ topicId: fx.topicId, active: "1" })],
  ["releasePostAction", actions.releasePostAction, () => ({ postId: fx.postId })],
  ["decideRemovalAction", actions.decideRemovalAction, () => ({ requestId: fx.removalId, decision: "remove" })],
  ["recheckProviderKeyAction", actions.recheckProviderKeyAction, () => ({})],
];

/** Nothing any refused call could have touched has changed. */
async function expectUntouched(): Promise<void> {
  expect(vi.mocked(patchPolicy)).not.toHaveBeenCalled();
  expect(vi.mocked(applyPreset)).not.toHaveBeenCalled();
  expect(vi.mocked(checkProviderKey)).not.toHaveBeenCalled();
  expect(await agentRow(RUN_FREE)).toMatchObject({ paused: false, enabled: true, interval_minutes: 360 });
  expect(await tickJobs([RUN_FREE])).toEqual([]);
  expect((await jobRow(fx.deadJobId)).status).toBe("dead");
  expect((await jobRow(fx.liveJobId)).status).toBe("queued");
  expect(check(await db.from("research_runs").select("status").eq("id", fx.liveRunId).single(), "live run").status).toBe("queued");
  expect(check(await db.from("topics").select("status").eq("id", fx.topicId).single(), "topic").status).toBe("candidate");
  expect(check(await db.from("posts").select("status").eq("id", fx.postId).single(), "post").status).toBe("quarantined");
  expect(check(await db.from("removal_requests").select("status").eq("id", fx.removalId).single(), "removal request").status).toBe("open");
  expect(await usageCount("research")).toBe(0);
  expect(await myAuditActions()).toEqual([]);
}

describe("access", () => {
  it.each(outsiders)("every console function refuses %s with 'not found' and changes nothing", async (_who, actorOf) => {
    const actor = actorOf();
    for (const [name, call] of consoleCalls) {
      await expect(call(actor), name).rejects.toBeInstanceOf(AdminNotFoundError);
    }
    await expectUntouched();
  });

  it("every console action answers 'not found' to anyone who is not an operator, before doing anything", async () => {
    vi.mocked(requireAdmin).mockImplementation(async () => notFound());
    for (const [name, action, fields] of consoleActions) {
      await expect(action(IDLE_RESULT, form(fields())), name).rejects.toMatchObject({ digest: "NEXT_HTTP_ERROR_FALLBACK;404" });
    }
    expect(vi.mocked(requireAdmin)).toHaveBeenCalledTimes(consoleActions.length);
    expect(vi.mocked(refresh)).not.toHaveBeenCalled();
    await expectUntouched();
  });

  it("an operator's action does the change, records it and refreshes the page", async () => {
    vi.mocked(requireAdmin).mockResolvedValue(admin);

    const paused = await actions.setAgentPausedAction(IDLE_RESULT, form({ agent: RUN_FREE, paused: "1" }));
    expect(paused).toMatchObject({ status: "ok" });
    expect((await agentRow(RUN_FREE)).paused).toBe(true);
    expect(vi.mocked(refresh)).toHaveBeenCalledTimes(1);

    const resumed = await actions.setAgentPausedAction(IDLE_RESULT, form({ agent: RUN_FREE, paused: "0" }));
    expect(resumed).toMatchObject({ status: "ok" });
    expect((await agentRow(RUN_FREE)).paused).toBe(false);

    // A value out of range comes back to the form with the operator's input, and changes nothing.
    const wrong = await actions.setAgentIntervalAction(IDLE_RESULT, form({ agent: RUN_FREE, minutes: "2" }));
    expect(wrong).toMatchObject({ status: "error", values: { minutes: "2" } });
    expect(wrong.fieldErrors?.minutes).toBeTruthy();
    expect((await agentRow(RUN_FREE)).interval_minutes).toBe(360);
    expect(vi.mocked(refresh)).toHaveBeenCalledTimes(2);

    expect(await myAuditActions()).toEqual(["admin.agent.pause", "admin.agent.resume"]);
  });
});

/* ------------------------------------------------------------------------------------------------
 * Controls: presets, pauses, policy sections
 * ---------------------------------------------------------------------------------------------- */

describe("presets", () => {
  it("applying each preset changes the stored policy, what getPolicy returns and the agent schedules", async () => {
    useStoredPolicy();
    const realKeys = Object.keys(PRESET_AGENT_INTERVALS.balanced);
    const intervalsBefore = check(await db.from("agents").select("key, interval_minutes").in("key", realKeys), "agent intervals");
    const pausesBefore = resolvePolicy(storedPolicyBefore?.value ?? null).pauses;
    try {
      // A schedule update the store lost (it does not check them) is set again by the console.
      const lostKey = intervalsBefore[0]?.key;
      expect(lostKey).toBeTruthy();
      // Every preset differs from the one applied before it, so each one really changes something.
      for (const preset of ["deep", "growth", "balanced"] as const) {
        if (preset === "growth") {
          vi.mocked(applyPreset).mockImplementationOnce(async (name, actorUserId) => {
            const applied = await realApplyPreset(name, actorUserId);
            await db.from("agents").update({ interval_minutes: 7 }).eq("key", lostKey);
            return applied;
          });
        }
        const result = await applyPresetAsOperator(admin, preset, new Date());
        expect(result.ok).toBe(true);

        const stored = await settingsRow("policy");
        expect(stored?.updated_by).toBe(ADMIN_ID);
        expect(resolvePolicy(stored?.value ?? null)).toEqual({ ...PRESETS[preset], pauses: pausesBefore });
        clearPolicyCache();
        expect(await getPolicy({ fresh: true })).toEqual({ ...PRESETS[preset], pauses: pausesBefore });

        const intervals = check(await db.from("agents").select("key, interval_minutes").in("key", realKeys), "agent intervals");
        const scheduled = Object.fromEntries(intervals.map((a) => [a.key, a.interval_minutes]));
        const expected = Object.fromEntries(Object.entries(PRESET_AGENT_INTERVALS[preset]).filter(([key]) => key in scheduled));
        expect(scheduled).toEqual(expected);

        const controls = await getControls(admin, new Date());
        expect(controls.policy.preset).toBe(preset);
        expect(controls.presets.filter((p) => p.current).map((p) => p.key)).toEqual([preset]);
      }
      expect([...PRESET_KEYS].sort()).toEqual(["balanced", "deep", "growth"]);
      expect(await applyPresetAsOperator(admin, "turbo", new Date())).toMatchObject({ ok: false });
      expect((await myAuditActions()).filter((a) => a === "policy.preset")).toHaveLength(3);
    } finally {
      await putBackSetting("policy", storedPolicyBefore);
      await Promise.all(intervalsBefore.map((a) => db.from("agents").update({ interval_minutes: a.interval_minutes }).eq("key", a.key)));
      clearPolicyCache();
    }
  });
});

describe("pause switches", () => {
  it("each pause holds exactly its own kind of work, as the worker's claim would see it", async () => {
    const customer = await insertJob({ background: false, paid: true });
    const paidBackground = await insertJob({ background: true, paid: true });
    const freeBackground = await insertJob({ background: true, paid: false });
    const agentWork = await insertJob({ background: true, paid: true, lens: LENS });
    const all = [customer, paidBackground, freeBackground, agentWork];

    expect(await claimable(all)).toEqual([...all].sort());

    expect(await setPause(admin, "allPaidBackground", true)).toMatchObject({ ok: true });
    expect(memory.pauses.allPaidBackground).toBe(true);
    expect(await claimable(all)).toEqual([customer, freeBackground].sort());
    expect(await setPause(admin, "allPaidBackground", true)).toMatchObject({ ok: true, message: "That pause was already on." });
    expect((await getQueue(admin, new Date())).holds).toMatchObject({ paid: true, background: false });
    const shown = await pausesInForce(memory);
    expect(shown.find((p) => p.key === "allPaidBackground")).toMatchObject({ by: "an operator" });
    expect(shown.find((p) => p.key === `agent:${HOLD}`)).toBeTruthy();

    await setPause(admin, "allPaidBackground", false);
    expect(await setPause(admin, "allBackground", true)).toMatchObject({ ok: true });
    expect(await claimable(all)).toEqual([customer]);
    await setPause(admin, "allBackground", false);

    // One agent paused or switched off: only its own work is held.
    expect(await setAgentPaused(admin, LENS, true, new Date())).toMatchObject({ ok: true });
    expect(await claimable(all)).toEqual([customer, paidBackground, freeBackground].sort());
    await setAgentPaused(admin, LENS, false, new Date());
    expect(await setAgentEnabled(admin, LENS, false, new Date())).toMatchObject({ ok: true });
    expect(await claimable(all)).toEqual([customer, paidBackground, freeBackground].sort());
    await setAgentEnabled(admin, LENS, true, new Date());
    expect(await claimable(all)).toEqual([...all].sort());

    // The pause switch keeps the preset; an unknown switch is refused.
    expect(memory.preset).toBe("balanced");
    expect(await setPause(admin, "everything", true)).toMatchObject({ ok: false });
    expect((await myAuditActions()).filter((a) => a === "admin.pause.set")).toHaveLength(4);
  });

  it("pausing new customer research refuses new customer work but holds nothing already queued", async () => {
    const queued = await insertJob({ background: false, paid: true });
    expect(await setPause(admin, "userResearch", true)).toMatchObject({ ok: true });
    expect(memory.pauses.userResearch).toBe(true);
    expect(await claimable([queued])).toEqual([queued]);

    const customer: Actor = { ...admin, userId: fx.userId, email: fx.email, isAdmin: false };
    const refused = await confirmVerification(customer, "@admintest").then(
      () => null,
      (err: unknown) => err,
    );
    expect(refused).toBeInstanceOf(ResearchError);
    expect((refused as ResearchError).code).toBe("paused");

    expect(await setPause(admin, "userResearch", false)).toMatchObject({ ok: true });
    expect(memory.pauses.userResearch).toBe(false);
  });

  it("the scheduler queues nothing for a paused kind of agent and leaves it due", async () => {
    const now = new Date(FUTURE);
    const mine = [SCHED_FREE, SCHED_PAID];
    try {
      await setPause(admin, "allBackground", true);
      expect(await runSchedulerTick(now, {}, { onlyAgents: mine })).toEqual({
        agentTicks: 0,
        sweeps: 0,
        recovered: 0,
        skipped: ["agent ticks and topic sweeps: all background work is paused"],
      });
      expect(await tickJobs(mine)).toEqual([]);
      for (const key of mine) expect(Date.parse((await agentRow(key)).next_run_at ?? "")).toBe(Date.parse("2089-12-31T23:00:00.000Z"));

      await setPause(admin, "allBackground", false);
      await setPause(admin, "allPaidBackground", true);
      const tick = await runSchedulerTick(now, {}, { onlyAgents: mine });
      const queued = await tickJobs(mine);
      await deleteTickJobs(mine);
      expect(tick).toEqual({ agentTicks: 1, sweeps: 0, recovered: 0, skipped: [`${SCHED_PAID}: paid background work is paused`] });
      expect(queued.map((j) => j.dedupe_key)).toEqual([agentTickKey(SCHED_FREE)]);
      expect(queued[0]).toMatchObject({ kind: "agent.tick", paid: false, background: true, lens: SCHED_FREE });
      expect((await agentRow(SCHED_PAID)).last_run_at).toBeNull();

      // Lifted: the paid agent that waited is queued on the next tick.
      await setPause(admin, "allPaidBackground", false);
      const after = await runSchedulerTick(now, {}, { onlyAgents: mine });
      const queuedAfter = await tickJobs(mine);
      await deleteTickJobs(mine);
      expect(after).toEqual({ agentTicks: 1, sweeps: 0, recovered: 0, skipped: [] });
      expect(queuedAfter.map((j) => j.dedupe_key)).toEqual([agentTickKey(SCHED_PAID)]);
    } finally {
      await deleteTickJobs(mine);
    }
  });
});

describe("policy sections", () => {
  it("saves a section within its ranges, makes the preset Custom and records what changed", async () => {
    const result = await savePolicySection(admin, "email", sectionForm({ "email.digestHourUtc": "7", "email.alertsPerDay": "2" }));
    expect(result).toMatchObject({ ok: true });
    expect(memory.email).toEqual({ digestHourUtc: 7, alertsPerDay: 2 });
    expect(memory.preset).toBe("custom");
    expect(vi.mocked(patchPolicy)).toHaveBeenCalledWith({ email: { digestHourUtc: 7, alertsPerDay: 2 } }, ADMIN_ID);

    const { data } = await db.from("audit_log").select("detail").eq("actor_user_id", ADMIN_ID).eq("action", "admin.policy.update").order("id", { ascending: false }).limit(1).single();
    expect(data?.detail).toMatchObject({ section: "email", changes: [{ path: "email.digestHourUtc", from: 14, to: 7 }, { path: "email.alertsPerDay", from: 1, to: 2 }] });

    expect(await savePolicySection(admin, "email", sectionForm({ "email.digestHourUtc": "7", "email.alertsPerDay": "2" }))).toMatchObject({ ok: true, message: "Nothing changed." });
  });

  it("refuses values outside their range and changes nothing", async () => {
    const before = memory;
    const result = await savePolicySection(admin, "email", sectionForm({ "email.digestHourUtc": "24", "email.alertsPerDay": "-1" }));
    expect(result.ok).toBe(false);
    expect(Object.keys(result.fieldErrors ?? {}).sort()).toEqual(["email.alertsPerDay", "email.digestHourUtc"]);
    expect(await savePolicySection(admin, "nonsense", sectionForm({}))).toMatchObject({ ok: false });
    expect(memory).toBe(before);
    expect(vi.mocked(patchPolicy)).not.toHaveBeenCalled();
  });
});

/* ------------------------------------------------------------------------------------------------
 * Costs
 * ---------------------------------------------------------------------------------------------- */

describe("costs", () => {
  const line = (lines: CostLine[], key: string) => lines.find((l) => l.key === key);

  it("adds up the ledger exactly, keeping provider-reported and estimated amounts apart", async () => {
    const report = await getCostReport(admin, COST_NOW);
    const total = { measured: 3.625, estimated: 0.3125 };

    expect(report.days).toHaveLength(30);
    expect(report.days.filter((d) => d.calls > 0)).toEqual([
      { day: new Date(COST_NOW.getTime() - 25 * DAY).toISOString().slice(0, 10), calls: 1, failedCalls: 0, spend: { measured: 2, estimated: 0 } },
      { day: new Date(COST_NOW.getTime() - 10 * DAY).toISOString().slice(0, 10), calls: 1, failedCalls: 0, spend: { measured: 1, estimated: 0 } },
      { day: new Date(COST_NOW.getTime() - 3 * DAY).toISOString().slice(0, 10), calls: 1, failedCalls: 1, spend: { measured: 0, estimated: 0 } },
      { day: new Date(COST_NOW.getTime() - 2 * DAY).toISOString().slice(0, 10), calls: 1, failedCalls: 1, spend: { measured: 0, estimated: 0.0625 } },
      { day: new Date(COST_NOW.getTime() - 1 * DAY).toISOString().slice(0, 10), calls: 1, failedCalls: 0, spend: { measured: 0.125, estimated: 0 } },
      { day: COST_NOW.toISOString().slice(0, 10), calls: 2, failedCalls: 0, spend: { measured: 0.5, estimated: 0.25 } },
    ]);
    expect(report.totals).toEqual({
      today: { measured: 0.5, estimated: 0.25 },
      last7Days: { measured: 0.625, estimated: 0.3125 },
      last30Days: total,
      // The request 25 days ago was last month.
      monthToDate: { measured: 1.625, estimated: 0.3125 },
    });
    expect([report.calls30Days, report.failedCalls30Days, report.unpricedCalls30Days]).toEqual([7, 2, 1]);

    expect(report.byModel).toEqual([{ key: MODEL, label: MODEL, note: null, calls: 7, failedCalls: 2, spend: total }]);
    expect(report.byOperation.map((l) => [l.key, l.calls, l.failedCalls, l.spend])).toEqual([
      [OP_CUSTOMER, 4, 0, { measured: 3.5, estimated: 0.25 }],
      [OP_BACKGROUND, 3, 2, { measured: 0.125, estimated: 0.0625 }],
    ]);
    expect(report.byOriginGroup.map((l) => [l.key, l.calls, l.spend])).toEqual([
      ["customer", 4, { measured: 3.5, estimated: 0.25 }],
      ["background", 2, { measured: 0.125, estimated: 0.0625 }],
      ["system", 1, { measured: 0, estimated: 0 }],
    ]);
    expect(line(report.byOrigin, "user")).toMatchObject({ calls: 3, spend: { measured: 2.5, estimated: 0.25 } });
    expect(line(report.byOrigin, "api")).toMatchObject({ calls: 1, spend: { measured: 1, estimated: 0 } });
    expect(line(report.byOrigin, "agent")).toMatchObject({ calls: 2, failedCalls: 1, spend: { measured: 0.125, estimated: 0.0625 } });

    expect(report.byAgent).toEqual([
      { key: COST_LENS, label: COST_LENS, note: COST_LENS, calls: 1, failedCalls: 0, spend: { measured: 0.125, estimated: 0 } },
      { key: "shared", label: "Shared sweep collection", note: expect.any(String), calls: 1, failedCalls: 1, spend: { measured: 0, estimated: 0.0625 } },
    ]);
    expect(report.byCustomer).toEqual([
      { key: fx.userId, label: fx.email, note: fx.userId, calls: 4, failedCalls: 0, spend: { measured: 3.5, estimated: 0.25 } },
      { key: "(background)", label: "No account (background and system work)", note: null, calls: 3, failedCalls: 2, spend: { measured: 0.125, estimated: 0.0625 } },
    ]);
    expect(report.bySession).toHaveLength(3);
    expect(report.bySession[0]).toMatchObject({ key: `run:${fx.runId}`, label: `Research run ${fx.runId.slice(0, 8)}`, calls: 2, spend: { measured: 0.5, estimated: 0.25 } });
    expect(report.bySession[0].note).toContain(fx.email);
    expect(report.bySession[1]).toMatchObject({ key: `run:${fx.sweepRunId}`, label: `Background sweep: ${TOPIC_NAME}`, calls: 1, spend: { measured: 0.125, estimated: 0 } });
    expect(report.bySession[2]).toMatchObject({ key: "(no run)", label: "Not part of a research run", calls: 4, failedCalls: 2, spend: { measured: 3, estimated: 0.0625 } });

    // One completed customer report in the window; 6 new posts; 2 new creators.
    expect(report.perCompletedReport).toEqual({ spend: { measured: 3.5, estimated: 0.25 }, count: 1, perUnit: { measured: 3.5, estimated: 0.25 } });
    expect(report.perNewPost).toEqual(perUnit(total, 6));
    expect(report.perNewCreator).toEqual(perUnit(total, 2));
    expect(report.failedOperations).toEqual({
      calls: 2,
      partial: false,
      spend: { measured: 0, estimated: 0.0625 },
      unpricedCalls: 1,
      topCodes: [
        { code: "auth", calls: 1 },
        { code: "timeout", calls: 1 },
      ],
    });
    expect(report.searchReuse.window).toEqual({ reused: 3, paid: 1, rate: 0.75 });
    expect(report.duplicates).toEqual({ newPosts: 6, duplicatePosts: 1, rate: 1 / 7 });
    // The last seven complete days: the spend 1, 2 and 3 days ago, averaged over 7 days.
    expect(report.projection30Days).toEqual({ spend: scaleSpend({ measured: 0.125, estimated: 0.0625 }, 30 / 7), basisDays: 7 });
  });

  it("never shows what a customer researched", async () => {
    const report = await getCostReport(admin, COST_NOW);
    expect(JSON.stringify(report)).not.toContain(PRIVATE);
  });
});

/* ------------------------------------------------------------------------------------------------
 * Agents
 * ---------------------------------------------------------------------------------------------- */

describe("agents", () => {
  it("lists agents and changes their switches and schedule", async () => {
    const listed = (await listAgents(admin, new Date())).find((a) => a.key === RUN_FREE);
    expect(listed).toMatchObject({ category: "system", paid: false, enabled: true, paused: false, intervalMinutes: 360, topicsDue: null });

    expect(await setAgentInterval(admin, RUN_FREE, 4, new Date())).toMatchObject({ ok: false });
    expect(await setAgentInterval(admin, RUN_FREE, 30, new Date())).toMatchObject({ ok: true });
    const changed = await agentRow(RUN_FREE);
    expect(changed.interval_minutes).toBe(30);
    // It never ran, so its next run stays where it was.
    expect(Date.parse(changed.next_run_at ?? "")).toBe(Date.parse("2099-01-01T00:00:00.000Z"));
    // An agent that ran before is next due one new interval after its last run.
    expect(await setAgentInterval(admin, RUN_PAID, 90, new Date())).toMatchObject({ ok: true });
    expect(Date.parse((await agentRow(RUN_PAID)).next_run_at ?? "")).toBe(Date.parse("2089-06-01T00:00:00.000Z") + 90 * MINUTE);

    expect(await setAgentPaused(admin, RUN_FREE, true, new Date())).toMatchObject({ ok: true });
    expect(await setAgentPaused(admin, RUN_FREE, true, new Date())).toMatchObject({ ok: true, message: expect.stringContaining("already") });
    expect((await listAgents(admin, new Date())).find((a) => a.key === RUN_FREE)?.paused).toBe(true);
    await setAgentPaused(admin, RUN_FREE, false, new Date());
    expect(await setAgentEnabled(admin, RUN_FREE, false, new Date())).toMatchObject({ ok: true });
    expect((await agentRow(RUN_FREE)).enabled).toBe(false);
    await setAgentEnabled(admin, RUN_FREE, true, new Date());
    await setAgentInterval(admin, RUN_FREE, 360, new Date());

    expect(await setAgentPaused(admin, `${KEY}-missing`, true, new Date())).toMatchObject({ ok: false });
    expect(await myAuditActions()).toEqual(
      expect.arrayContaining(["admin.agent.interval", "admin.agent.pause", "admin.agent.resume", "admin.agent.disable", "admin.agent.enable"]),
    );
  });

  it("runs a system agent now, once, and refuses while it or its kind of work is paused", async () => {
    try {
      await setAgentPaused(admin, RUN_FREE, true, new Date());
      expect(await runAgentNow(admin, RUN_FREE, new Date())).toMatchObject({ ok: false, jobs: 0 });
      await setAgentPaused(admin, RUN_FREE, false, new Date());
      await setAgentEnabled(admin, RUN_FREE, false, new Date());
      expect(await runAgentNow(admin, RUN_FREE, new Date())).toMatchObject({ ok: false, jobs: 0 });
      await setAgentEnabled(admin, RUN_FREE, true, new Date());
      await setPause(admin, "allBackground", true);
      expect(await runAgentNow(admin, RUN_FREE, new Date())).toMatchObject({ ok: false, jobs: 0 });
      await setPause(admin, "allBackground", false);
      await setPause(admin, "allPaidBackground", true);
      expect(await runAgentNow(admin, RUN_PAID, new Date())).toMatchObject({ ok: false, jobs: 0 });
      expect(await tickJobs([RUN_FREE, RUN_PAID])).toEqual([]);

      // Unpaid work still runs while paid work is paused; asking twice queues it once.
      expect(await runAgentNow(admin, RUN_FREE, new Date())).toMatchObject({ ok: true, jobs: 1 });
      expect(await runAgentNow(admin, RUN_FREE, new Date())).toMatchObject({ ok: true, jobs: 1 });
      const queued = await tickJobs([RUN_FREE]);
      await deleteTickJobs([RUN_FREE]);
      expect(queued).toHaveLength(1);
      expect(queued[0]).toMatchObject({ kind: "agent.tick", payload: { agent: RUN_FREE }, background: true, paid: false, lens: RUN_FREE });
      expect((await myAuditActions()).filter((a) => a === "admin.agent.run")).toHaveLength(2);
    } finally {
      await deleteTickJobs([RUN_FREE, RUN_PAID]);
    }
  });
});

/* ------------------------------------------------------------------------------------------------
 * Queue
 * ---------------------------------------------------------------------------------------------- */

describe("queue", () => {
  it("shows failed work without its payload and retries it once", async () => {
    const view = await getQueue(admin, new Date());
    expect(view.failed.find((j) => j.id === fx.deadJobId)).toMatchObject({ kind: "email.send", status: "dead", attempts: 3, maxAttempts: 3, lens: HOLD, background: true });
    expect(JSON.stringify(view)).not.toContain(PRIVATE);

    expect(await retryJob(admin, fx.deadJobId)).toMatchObject({ ok: true });
    expect(await jobRow(fx.deadJobId)).toMatchObject({ status: "queued", attempts: 0 });
    // It belongs to a paused agent of this file, so no worker takes it.
    expect(await claimable([fx.deadJobId])).toEqual([]);
    expect(await retryJob(admin, fx.deadJobId)).toMatchObject({ ok: false, message: "That job is not in a failed state any more." });
    expect(await retryJob(admin, randomUUID())).toMatchObject({ ok: false, message: "That job no longer exists." });
    expect(await retryJob(admin, "not-an-id")).toMatchObject({ ok: false });
    expect((await myAuditActions()).filter((a) => a === "admin.job.retry")).toHaveLength(1);
  });

  it("stops a customer's run, cancels its waiting jobs and gives today's allowance unit back", async () => {
    // The customer used one unit of research when the run started.
    expect((await takeLimit(buckets.usage("research", fx.userId), { limit: 1000, windowSeconds: 86_400, cost: 1 })).allowed).toBe(true);
    expect(await usageCount("research")).toBe(1);

    expect(await stopRun(admin, fx.liveRunId, new Date())).toMatchObject({ ok: true, cancelledJobs: 1 });
    expect(check(await db.from("research_runs").select("status").eq("id", fx.liveRunId).single(), "run").status).toBe("cancelled");
    expect((await jobRow(fx.liveJobId)).status).toBe("cancelled");
    expect(await usageCount("research")).toBe(0);

    expect(await stopRun(admin, fx.liveRunId, new Date())).toMatchObject({ ok: false, cancelledJobs: 0 });
    expect(await stopRun(admin, randomUUID(), new Date())).toMatchObject({ ok: false });
    expect((await myAuditActions()).filter((a) => a === "admin.run.stop")).toHaveLength(1);
  });
});

/* ------------------------------------------------------------------------------------------------
 * Customers
 * ---------------------------------------------------------------------------------------------- */

describe("customers", () => {
  async function findCustomer() {
    for (let page = 1; page <= 200; page++) {
      const view = await listCustomers(admin, new Date(), page);
      const found = view.customers.find((c) => c.userId === fx.userId);
      if (found) return { view, found };
      if (view.customers.length < view.pageSize) break;
    }
    throw new Error("the test customer is not listed");
  }

  it("lists account facts only, never what the customer wrote", async () => {
    const { view, found } = await findCustomer();
    expect(found).toMatchObject({ email: fx.email, emailVerified: true, onboarding: "completed", runsThisMonth: 2, isOperator: false });
    expect(found.allowancesToday.map((a) => a.kind)).toEqual([...ALLOWANCE_KINDS]);
    expect(JSON.stringify(view)).not.toContain(PRIVATE);
  });

  it("grants extra units for today by lowering today's counter", async () => {
    const before = await usageCount("research");
    expect(await grantAllowance(admin, { userId: fx.userId, kind: "research", amount: 3 }, new Date())).toMatchObject({ ok: true });
    expect(await usageCount("research")).toBe(before - 3);
    expect((await findCustomer()).found.allowancesToday.find((a) => a.kind === "research")?.used).toBe(before - 3);

    for (const input of [
      { userId: fx.userId, kind: "research", amount: 0 },
      { userId: fx.userId, kind: "research", amount: 101 },
      { userId: fx.userId, kind: "research", amount: 1.5 },
      { userId: fx.userId, kind: "everything", amount: 1 },
      { userId: randomUUID(), kind: "research", amount: 1 },
      { userId: "not-an-id", kind: "research", amount: 1 },
    ]) {
      expect(await grantAllowance(admin, input, new Date()), JSON.stringify(input)).toMatchObject({ ok: false });
    }
    expect(await usageCount("research")).toBe(before - 3);
    expect((await myAuditActions()).filter((a) => a === "admin.allowance.grant")).toHaveLength(1);
  });
});

/* ------------------------------------------------------------------------------------------------
 * Data
 * ---------------------------------------------------------------------------------------------- */

describe("data", () => {
  it("switches a topic on and off, never a merged one", async () => {
    const candidates = await getData(admin, new Date(), { topicStatus: "candidate" });
    expect(candidates.topics.find((t) => t.id === fx.topicId)).toMatchObject({ name: TOPIC_NAME, status: "candidate", activeFindings: 0, lastSweepAt: null });
    expect(candidates.topics.every((t) => t.status === "candidate")).toBe(true);

    try {
      expect(await setTopicActive(admin, fx.topicId, true, new Date())).toMatchObject({ ok: true });
      expect(check(await db.from("topics").select("status").eq("id", fx.topicId).single(), "topic").status).toBe("active");
    } finally {
      // Never leave this file's topic active: background sweeps pick active topics.
      expect(await setTopicActive(admin, fx.topicId, false, new Date())).toMatchObject({ ok: true });
    }
    expect(check(await db.from("topics").select("status").eq("id", fx.topicId).single(), "topic").status).toBe("paused");
    expect(await setTopicActive(admin, fx.topicId, false, new Date())).toMatchObject({ ok: true, message: expect.stringContaining("already") });
    expect(await setTopicActive(admin, fx.mergedTopicId, true, new Date())).toMatchObject({ ok: false });
    expect(check(await db.from("topics").select("status").eq("id", fx.mergedTopicId).single(), "topic").status).toBe("merged");
    expect(await setTopicActive(admin, randomUUID(), true, new Date())).toMatchObject({ ok: false });
    expect(await myAuditActions()).toEqual(expect.arrayContaining(["admin.topic.activate", "admin.topic.deactivate"]));
  });

  it("lists removal requests and quarantined posts, and releases a post once", async () => {
    const view = await getData(admin, new Date());
    expect(view.removals.decisionsAvailable).toBe(true);
    expect(view.removals.items.find((r) => r.id === fx.removalId)).toMatchObject({ kind: "post", status: "open", requesterEmail: `${KEY}-requester@example.test` });
    expect(view.quarantined.find((p) => p.id === fx.postId)).toMatchObject({ handle: `ait${suffix}`, status: "quarantined", reason: "admin test: waiting for a check", releasable: true, heldBecause: null });

    expect(await releaseQuarantinedPost(admin, fx.postId, new Date())).toMatchObject({ ok: true });
    expect(check(await db.from("posts").select("status, status_reason").eq("id", fx.postId).single(), "post")).toEqual({ status: "active", status_reason: null });
    expect(await releaseQuarantinedPost(admin, fx.postId, new Date())).toMatchObject({ ok: false });
    expect((await myAuditActions()).filter((a) => a === "admin.post.release")).toHaveLength(1);
  });

  it("never releases a post whose creator was removed", async () => {
    const view = await getData(admin, new Date());
    expect(view.quarantined.find((p) => p.id === fx.heldPostId)).toMatchObject({ handle: `aitx${suffix}`, releasable: false, heldBecause: "Its creator was removed from the library." });
    const refused = await releaseQuarantinedPost(admin, fx.heldPostId, new Date());
    expect(refused).toMatchObject({ ok: false, message: expect.stringContaining("creator was removed") });
    expect(check(await db.from("posts").select("status, status_reason").eq("id", fx.heldPostId).single(), "post")).toEqual({ status: "quarantined", status_reason: "admin test: integrity check" });
    expect((await myAuditActions()).filter((a) => a === "admin.post.release")).toHaveLength(1);

    // The rule itself.
    expect(releaseHold({ status_reason: REMOVAL_STATUS_REASON }, "active")).toBe("Taken out on a removal request.");
    expect(releaseHold({ status_reason: null }, "quarantined")).toBe("Its creator is set aside.");
    expect(releaseHold({ status_reason: null }, undefined)).toBe("Its creator is no longer in the library.");
    expect(releaseHold({ status_reason: "integrity" }, "unavailable")).toBeNull();
  });

  it("decides removal requests through the removals module, and a removed post is never released", async () => {
    const now = new Date();
    // The earlier test put this file's post back into the library.
    expect(check(await db.from("posts").select("status").eq("id", fx.postId).single(), "post").status).toBe("active");

    // Reject: the request is closed and nothing else changes.
    expect(await decideRemovalRequest(admin, fx.rejectRemovalId, "reject", now)).toEqual({ ok: true, message: "Request rejected. Nothing was removed." });
    expect(check(await db.from("removal_requests").select("status, resolved_by").eq("id", fx.rejectRemovalId).single(), "request")).toEqual({ status: "rejected", resolved_by: ADMIN_ID });

    // Remove: the post is taken out of the library ...
    expect(await decideRemovalRequest(admin, fx.removalId, "remove", now)).toMatchObject({ ok: true, message: expect.stringContaining("1 post taken out") });
    expect(check(await db.from("posts").select("status, status_reason").eq("id", fx.postId).single(), "post")).toEqual({ status: "quarantined", status_reason: REMOVAL_STATUS_REASON });
    expect(check(await db.from("removal_requests").select("status, resolved_by").eq("id", fx.removalId).single(), "request")).toEqual({ status: "done", resolved_by: ADMIN_ID });

    // ... is not offered for release, and the console refuses to put it back.
    const view = await getData(admin, now, { removals: "all" });
    expect(view.quarantined.find((p) => p.id === fx.postId)).toBeUndefined();
    expect(view.removals.items.find((r) => r.id === fx.removalId)).toMatchObject({ status: "done" });
    expect(await releaseQuarantinedPost(admin, fx.postId, now)).toMatchObject({ ok: false, message: expect.stringContaining("removal request") });
    expect(check(await db.from("posts").select("status, status_reason").eq("id", fx.postId).single(), "post")).toEqual({ status: "quarantined", status_reason: REMOVAL_STATUS_REASON });

    // Deciding again the same way changes nothing; the other way, or nonsense, is refused.
    expect(await decideRemovalRequest(admin, fx.removalId, "remove", now)).toMatchObject({ ok: true, message: expect.stringContaining("already") });
    expect(await decideRemovalRequest(admin, fx.removalId, "reject", now)).toMatchObject({ ok: false });
    expect(await decideRemovalRequest(admin, fx.rejectRemovalId, "delete", now)).toMatchObject({ ok: false });
    expect(await decideRemovalRequest(admin, randomUUID(), "remove", now)).toMatchObject({ ok: false });
    expect(await decideRemovalRequest(admin, "not-an-id", "remove", now)).toMatchObject({ ok: false });

    const actionsDone = await myAuditActions();
    expect(actionsDone.filter((a) => a === "removal.resolve")).toHaveLength(2);
    expect(actionsDone.filter((a) => a === "admin.post.release")).toHaveLength(1);
    const history = await getControls(admin, now);
    expect(history.audit.filter((e) => e.action === "removal.resolve").map((e) => e.what)).toEqual(
      expect.arrayContaining([`Removed a post on request ${fx.removalId.slice(0, 8)}.`, `Rejected removal request ${fx.rejectRemovalId.slice(0, 8)} (creator).`]),
    );
  });
});

/* ------------------------------------------------------------------------------------------------
 * Health
 * ---------------------------------------------------------------------------------------------- */

describe("health", () => {
  it("checks the Grok key at most once per 10 minutes, and on request at most once per 30 seconds", async () => {
    const calls = () => vi.mocked(checkProviderKey).mock.calls.length;
    clearProviderKeyCache();
    try {
      const t0 = FUTURE;
      expect(await providerKeyStatus(new Date(t0))).toMatchObject({ ok: true, checkedAt: new Date(t0).toISOString() });
      expect(calls()).toBe(1);
      await providerKeyStatus(new Date(t0 + MINUTE));
      expect(calls()).toBe(1);
      // Another server instance (no memory) uses the stored result.
      clearProviderKeyCache();
      expect((await providerKeyStatus(new Date(t0 + 2 * MINUTE))).checkedAt).toBe(new Date(t0).toISOString());
      expect(calls()).toBe(1);
      await providerKeyStatus(new Date(t0 + 11 * MINUTE));
      expect(calls()).toBe(2);
      await providerKeyStatus(new Date(t0 + 11 * MINUTE + 10_000), { force: true });
      expect(calls()).toBe(2);
      await recheckProviderKey(admin, new Date(t0 + 12 * MINUTE));
      expect(calls()).toBe(3);
      expect(await myAuditActions()).toContain("admin.provider.recheck");
    } finally {
      clearProviderKeyCache();
      await putBackSetting(OPS_KEYS.providerKey, opsBefore.get(OPS_KEYS.providerKey) ?? null);
    }
  });

  it("reports the five checks and the configuration without any secret value", async () => {
    const view = await getHealth(admin, new Date());
    expect(view.checks.map((c) => c.key)).toEqual(["database", "provider", "email", "scheduler", "worker"]);
    expect(view.checks.find((c) => c.key === "database")?.state).not.toBe("error");
    expect(view.config.length).toBeGreaterThan(0);
    const text = JSON.stringify(view);
    for (const name of ["CRON_SECRET", "SUPABASE_SERVICE_ROLE_KEY", "XAI_API_KEY", "RESEND_API_KEY", "APP_SECRET"]) {
      const value = process.env[name];
      if (value && value.length >= 8) expect(text, name).not.toContain(value);
    }
  });

  it("keeps the last scheduler and worker heartbeats", async () => {
    try {
      await recordHeartbeat("scheduler", new Date(FUTURE), { agentTicks: 2, sweeps: 1, recovered: 0, held: 0, failedSteps: 0 });
      await recordHeartbeat("worker", new Date(FUTURE + MINUTE), { claimed: 3 });
      const beats = await readHeartbeats();
      expect(beats.scheduler).toEqual({ at: new Date(FUTURE).toISOString(), summary: { agentTicks: 2, sweeps: 1, recovered: 0, held: 0, failedSteps: 0 } });
      expect(beats.worker).toEqual({ at: new Date(FUTURE + MINUTE).toISOString(), summary: { claimed: 3 } });
    } finally {
      await putBackSetting(OPS_KEYS.scheduler, opsBefore.get(OPS_KEYS.scheduler) ?? null);
      await putBackSetting(OPS_KEYS.worker, opsBefore.get(OPS_KEYS.worker) ?? null);
    }
  });

  it("gives an operator the overview", async () => {
    const view = await getOverview(admin, new Date());
    expect(view.health.map((c) => c.key)).toEqual(["database", "provider", "email", "scheduler", "worker"]);
    expect(view.pauses.find((p) => p.key === `agent:${HOLD}`)).toBeTruthy();
  });
});
