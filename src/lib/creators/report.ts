import "server-only";
import { z } from "zod";
import type { Actor } from "@/lib/auth/actor";
import { isAdmin } from "@/lib/auth/admin";
import {
  assessPosts,
  followerHistory,
  getCreatorByHandle,
  getLatestBaseline,
  ingestOutcome,
  isBaselineFresh,
  listCreatorPosts,
  recomputeBaseline,
  touchCreatorCounters,
  type LibraryPost,
} from "@/lib/corpus";
import { env } from "@/lib/env";
import { FatalError, ProviderError, describeError, isRetryable } from "@/lib/errors";
import { logEvent } from "@/lib/events";
import { enqueue } from "@/lib/jobs/queue";
import { PRIORITY, type JobContext } from "@/lib/jobs/types";
import { consumeAllowance, hashForBucket, ipLimitKey, normalizeIp, peekLimit, refundAllowance, takeLimit } from "@/lib/limits";
import { buildEvidenceItems, pickEvidence, toEvidenceRow, type EvidenceRow } from "@/lib/research/evidence";
import { ResearchError } from "@/lib/research/errors";
import type { Policy } from "@/lib/settings/policy";
import { getPolicy } from "@/lib/settings/store";
import type { Json, Tables } from "@/lib/supabase/database.types";
import { svc, unwrap, unwrapRows, type Db } from "@/lib/supabase/service";
import { fetchProfile, fetchTimeline, gradeCreator, recordCallOutcome, type CallContext, type CallOrigin } from "@/lib/xai";
import {
  WORDING_UNAVAILABLE,
  computeCreatorStats,
  enforceAssessment,
  gradeFromStats,
  publicGradeSummary,
  reportLimitations,
  statsForWriting,
  supportForReport,
  type GradePost,
} from "./grade";
import { handleLikePattern, parseHandle, profileLink } from "./handles";
import { refreshRankingEntry } from "./rankings";
import {
  CreatorReportSchema,
  parseCreatorReport,
  type CreatorAssessment,
  type CreatorReport,
  type CreatorReportList,
  type CreatorReportStatus,
  type CreatorReportSummary,
  type CreatorReportVia,
  type CreatorReportView,
  type GradeLetter,
} from "./types";

/**
 * Creator reports ("the grader"): what a public X account's own posts show, measured by the
 * shared qualification engine, graded by code and described in writing that code has checked.
 *
 * Which handles a customer looked up is PRIVATE to them: nothing here exposes `requested_by`,
 * and nothing lists another customer's requests. The report itself contains public data only.
 *
 * Request → job:
 *   requestCreatorReport  parse → pause → provider → reuse a fresh report → allowance → queue
 *   runCreatorReport      collect (library or one timeline read, one profile read at most)
 *                         → measure (baseline, assessment, statistics, grade, evidence)
 *                         → write (one wording call, enforced in code) → save
 * Each paid step is persisted before the next one, so a retried job never pays twice.
 */

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const DAY_SECONDS = 86_400;

/** Live validation: a creator history read needs two pages of 10 posts. */
const TIMELINE_MAX_POSTS = 20;
const TIMELINE_MAX_TURNS = 5;
/** The library is good enough without a new read when it holds at least this many measured posts. */
const LIBRARY_REUSE_MIN_MEASURED = 8;
/** Posts of the account looked at for the report. */
const REPORT_POST_LIMIT = 60;
const TOP_POSTS = 8;
/** A visitor's report can be opened by its id for this long. */
const VISITOR_READ_HOURS = 24;
/** A running report whose progress has not moved for this long was abandoned by a worker that stopped. */
const STALE_MS = 10 * 60_000;

const COMPARABLE = new Set(["original", "quote", "unknown"]);

const REPORT_COLUMNS = "id, handle, creator_id, requested_by, requested_via, status, report, error, cost_usd, created_at, completed_at" as const;
type ReportRow = Pick<
  Tables<"creator_reports">,
  "id" | "handle" | "creator_id" | "requested_by" | "requested_via" | "status" | "report" | "error" | "cost_usd" | "created_at" | "completed_at"
>;

/** `requested_by` is read only to settle an abandoned report; a view never contains it. */
const VIEW_COLUMNS = "id, handle, requested_by, status, report, error, created_at, completed_at" as const;
type ViewRow = Pick<Tables<"creator_reports">, "id" | "handle" | "requested_by" | "status" | "report" | "error" | "created_at" | "completed_at">;

/* ------------------------------------------------------------------------------------------------
 * Progress kept on the row while a report is being prepared
 * ---------------------------------------------------------------------------------------------- */

const StageSchema = z.enum(["queued", "collecting", "measuring", "writing"]);
type Stage = z.infer<typeof StageSchema>;

const STAGE_LABEL: Record<Stage, string> = {
  queued: "Waiting to start",
  collecting: "Reading the account's recent posts",
  measuring: "Measuring how the posts performed",
  writing: "Writing the assessment",
};

const CollectedSchema = z.object({
  at: z.string(),
  /** True when the library already held enough and no timeline was read. */
  reused_library: z.boolean(),
  /** True when the timeline read returned something that was stored. */
  fetched: z.boolean(),
  timeline_call_id: z.string().nullable(),
  profile_checked: z.boolean(),
});
type Collected = z.infer<typeof CollectedSchema>;

const ProgressSchema = z.object({
  kind: z.literal("progress"),
  stage: StageSchema,
  updated_at: z.string(),
  /** Which attempt of which job holds the report (compare-and-set token). */
  owner: z.string().nullable(),
  /** A visitor's daily-limit bucket (a one-way hash, never an address), for the in-progress check and refunds. */
  quota: z.string().nullable(),
  collected: CollectedSchema.nullable(),
  /** The measured report, before the written assessment. */
  measured: CreatorReportSchema.nullable(),
});
type Progress = z.infer<typeof ProgressSchema>;

function readProgress(value: unknown): Progress | null {
  const parsed = ProgressSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function newProgress(quota: string | null, now: Date): Progress {
  return { kind: "progress", stage: "queued", updated_at: now.toISOString(), owner: null, quota, collected: null, measured: null };
}

function toJson(value: unknown): Json {
  return JSON.parse(JSON.stringify(value ?? null)) as Json;
}

/* ------------------------------------------------------------------------------------------------
 * Customer-facing wording
 * ---------------------------------------------------------------------------------------------- */

export function notFoundMessage(handle: string): string {
  return `We couldn't find public posts for @${handle}. Check the spelling — private or new accounts can't be analysed.`;
}

function failedMessage(refunded: boolean): string {
  return refunded
    ? "We couldn't finish this report. It doesn't count towards today's reports — please try again in a little while."
    : "We couldn't finish this report. Please try again in a little while.";
}

/** A report that cannot be produced for a reason the customer should hear as it is. */
class ReportFailure extends Error {
  constructor(readonly customerMessage: string) {
    super(customerMessage);
    this.name = "ReportFailure";
  }
}

/** This attempt no longer holds the report (another attempt took it over). */
class LostOwnership extends Error {
  constructor() {
    super("The creator report is held by another attempt");
    this.name = "LostOwnership";
  }
}

/* ------------------------------------------------------------------------------------------------
 * Small helpers
 * ---------------------------------------------------------------------------------------------- */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

function providerConfigured(): boolean {
  return env.fakeProvider() || env.xaiApiKey() !== null;
}

function callOrigin(via: string): CallOrigin {
  switch (via) {
    case "api":
      return "api";
    case "mcp":
      return "mcp";
    case "extension":
      return "extension";
    case "agent":
      return "agent";
    default:
      return "user";
  }
}

function utcDay(date: Date): number {
  return Math.floor(date.getTime() / DAY_MS);
}

/** The daily-limit bucket of a visitor's address (hashed: buckets never hold an address in the clear). */
export function visitorReportBucket(ip: string): string {
  return `anon-grade:ip:${hashForBucket(`ip|${ipLimitKey(ip)}`)}`;
}

async function addCost(reportId: string, costUsd: number): Promise<void> {
  if (!Number.isFinite(costUsd) || costUsd <= 0) return;
  unwrap(await svc().rpc("creator_report_add_cost", { p_id: reportId, p_cost: costUsd }), "add creator report cost");
}

type CreatorRecord = {
  id: string;
  handle: string;
  display_name: string | null;
  bio: string | null;
  followers: number | null;
  following: number | null;
  followers_observed_at: string | null;
  profile_observed_at: string | null;
  status: string;
};

async function loadCreatorRecord(handle: string): Promise<CreatorRecord | null> {
  const rows = unwrapRows(
    await svc()
      .from("creators")
      .select("id, handle, display_name, bio, followers, following, followers_observed_at, profile_observed_at, status")
      .eq("platform", "x")
      .eq("handle_lower", handle)
      .limit(1),
    "load creator for report",
  );
  return rows[0] ?? null;
}

/** Accounts removed on request or set aside by integrity checks are never analysed. */
function isBlocked(status: string | null | undefined): boolean {
  return status === "removed" || status === "quarantined";
}

/* ------------------------------------------------------------------------------------------------
 * Requesting a report
 * ---------------------------------------------------------------------------------------------- */

export type RequestCreatorReportInput = { handle: string; via: CreatorReportVia };

/**
 * Ask for a creator report on a public X handle. Entering a handle never means owning it.
 *
 * Order: handle → operator pause → provider → reuse (a fresh complete report, or one already being
 * prepared for the same customer or visitor) → allowance (signed in: confirmed email and the daily
 * "grades" allowance; visitor: a per-address daily limit) → queue.
 *
 * A reused report costs nothing. A signed-in customer gets their own copy of it (cost 0) so their
 * history is complete; a visitor gets a copy they can open by its id for 24 hours.
 * Throws ResearchError with a message that can be shown as written.
 */
export async function requestCreatorReport(
  actor: Actor | null,
  input: RequestCreatorReportInput,
  opts: { ip?: string | null; now?: Date } = {},
): Promise<{ reportId: string; reused: boolean }> {
  const now = opts.now ?? new Date();
  const handle = parseHandle(input.handle);
  if (!handle) throw new ResearchError("invalid_input", "Enter an X handle such as @name, or a link to the account's profile.");

  const policy = await getPolicy();
  if (policy.pauses.userResearch) throw new ResearchError("paused", "Creator reports are paused for a short while. Please try again soon.");
  if (!providerConfigured()) throw new ResearchError("unavailable", "Creator reports aren't available right now. Please try again later.");

  const known = await loadCreatorRecord(handle);
  if (known && isBlocked(known.status)) throw new ResearchError("unavailable", `We can't prepare a report for @${handle}.`);

  // Reuse a report that is still fresh: no provider call, no allowance.
  const reused = await reuseFreshReport(actor, handle, input.via, policy, now);
  if (reused) return { reportId: reused, reused: true };

  // One report at a time per handle and requester (a report whose job has ended is settled first).
  if (actor) {
    const live = unwrapRows(
      await actor.db
        .from("creator_reports")
        .select("id, status, created_at, requested_by, report")
        .eq("requested_by", actor.userId)
        .ilike("handle", handleLikePattern(handle))
        .in("status", ["queued", "running"])
        .order("created_at", { ascending: false })
        .limit(1),
      "find a report in progress",
    );
    if (live[0] && !(await settleAbandoned(live, now)).has(live[0].id)) return { reportId: live[0].id, reused: true };
  }

  let quota: string | null = null;
  if (actor) {
    if (!actor.emailVerified) throw new ResearchError("not_verified", "Confirm your email address to get creator reports.");
    const allowance = await consumeAllowance(actor, "grades");
    if (!allowance.allowed) throw new ResearchError("allowance_reached", allowance.message ?? "You have used today's creator reports. They reset at midnight UTC.");
  } else {
    const ip = normalizeIp(opts.ip ?? null);
    if (!ip) throw new ResearchError("unavailable", "We couldn't start a report from here. Create a free account to get creator reports.");
    const limit = policy.usage.anonGradesPerDay;
    if (limit <= 0) throw new ResearchError("allowance_reached", "Create a free account to get creator reports.");
    quota = visitorReportBucket(ip);
    const live = unwrapRows(
      await svc()
        .from("creator_reports")
        .select("id, status, created_at, requested_by, report")
        .is("requested_by", null)
        .ilike("handle", handleLikePattern(handle))
        .in("status", ["queued", "running"])
        .eq("report->>quota", quota)
        .order("created_at", { ascending: false })
        .limit(1),
      "find a visitor report in progress",
    );
    if (live[0] && !(await settleAbandoned(live, now)).has(live[0].id)) return { reportId: live[0].id, reused: true };
    const taken = await takeLimit(quota, { limit, windowSeconds: DAY_SECONDS });
    if (!taken.allowed) {
      throw new ResearchError(
        "allowance_reached",
        limit === 1 ? "You've used today's free creator report. Create a free account to get more." : "You've used today's free creator reports. Create a free account to get more.",
      );
    }
  }

  const giveBack = async () => {
    await returnAllowance({ requestedBy: actor?.userId ?? null, createdAt: now, quota }, now, actor?.isAdmin ?? false);
  };

  let reportId: string;
  try {
    const rows = unwrapRows(
      await svc()
        .from("creator_reports")
        .insert({ handle, creator_id: known?.id ?? null, requested_by: actor?.userId ?? null, requested_via: input.via, status: "queued", report: toJson(newProgress(quota, now)) })
        .select("id"),
      "create creator report",
    );
    if (!rows[0]) throw new FatalError("The creator report row was not created", { code: "report_not_created" });
    reportId = rows[0].id;
  } catch (err) {
    await giveBack();
    await logEvent("error", "creators.report", "A creator report could not be created", { error: describeError(err) }, "creator_report_create_failed");
    throw new ResearchError("unavailable", "We couldn't start this report. Please try again in a moment.");
  }

  try {
    await enqueue(
      "creator.report",
      { reportId },
      { priority: actor ? PRIORITY.interactive : PRIORITY.onboarding, userId: actor?.userId ?? null, dedupeKey: `creator-report:${reportId}`, paid: true, background: false },
    );
  } catch (err) {
    await giveBack();
    await svc().from("creator_reports").update({ status: "failed", error: failedMessage(true), completed_at: now.toISOString() }).eq("id", reportId).eq("status", "queued");
    await logEvent("error", "creators.report", "A creator report could not be queued", { reportId, error: describeError(err) }, "creator_report_enqueue_failed");
    throw new ResearchError("unavailable", "We couldn't start this report. Please try again in a moment.");
  }
  return { reportId, reused: false };
}

/**
 * A complete report on this handle younger than `cache.gradeFreshHours`, made available to the
 * requester: their own when they have one, otherwise a free copy (cost 0, new id, the original's
 * completion time so freshness is never extended). Null when there is nothing fresh.
 */
async function reuseFreshReport(actor: Actor | null, handle: string, via: CreatorReportVia, policy: Policy, now: Date): Promise<string | null> {
  const since = new Date(now.getTime() - policy.cache.gradeFreshHours * HOUR_MS).toISOString();
  const freshReports = (db: Db = svc()) =>
    db.from("creator_reports").select(REPORT_COLUMNS).ilike("handle", handleLikePattern(handle)).eq("status", "complete").gte("completed_at", since);
  const firstValid = (rows: ReportRow[]) =>
    rows.map((row) => ({ row, report: parseCreatorReport(row.report) })).find((f): f is { row: ReportRow; report: CreatorReport } => f.report !== null) ?? null;

  // The requester's own fresh report (or, for a visitor, one a visitor can open), looked up on its
  // own: copies share their source's completion time, so among many copies of a popular report a
  // general "newest first" page could miss it and a new copy would be made on every request.
  if (actor) {
    const own = firstValid(unwrapRows(await freshReports(actor.db).eq("requested_by", actor.userId).order("completed_at", { ascending: false }).limit(5), "find own fresh creator report"));
    if (own) return own.row.id;
  } else {
    const readable = new Date(now.getTime() - VISITOR_READ_HOURS * HOUR_MS).toISOString();
    const visitor = firstValid(
      unwrapRows(
        await freshReports().is("requested_by", null).neq("requested_via", "agent").gt("created_at", readable).order("completed_at", { ascending: false }).limit(5),
        "find a fresh visitor creator report",
      ),
    );
    if (visitor) return visitor.row.id;
  }

  const source = firstValid(unwrapRows(await freshReports().order("completed_at", { ascending: false }).limit(10), "find a fresh creator report"));
  if (!source) return null;
  const copy = unwrapRows(
    await svc()
      .from("creator_reports")
      .insert({
        handle,
        creator_id: source.row.creator_id,
        requested_by: actor?.userId ?? null,
        requested_via: via,
        status: "complete",
        report: toJson(source.report),
        cost_usd: 0,
        completed_at: source.row.completed_at,
      })
      .select("id"),
    "copy a fresh creator report",
  );
  return copy[0]?.id ?? null;
}

/**
 * Give back the unit a report used: the customer's "grades" allowance, or the visitor's daily
 * report. Only on the day it was taken (yesterday's counter is already gone). Never throws.
 */
async function returnAllowance(row: { requestedBy: string | null; createdAt: Date; quota: string | null }, now: Date, knownAdmin?: boolean): Promise<boolean> {
  if (utcDay(row.createdAt) !== utcDay(now)) return false;
  try {
    if (row.requestedBy) {
      const admin = knownAdmin ?? (await isAdmin(row.requestedBy));
      const owner: Actor = { userId: row.requestedBy, email: null, emailVerified: true, isAdmin: admin, via: "api_key", scopes: [], db: svc() };
      await refundAllowance(owner, "grades");
      return true;
    }
    if (row.quota) {
      const state = await peekLimit(row.quota, { limit: 1, windowSeconds: DAY_SECONDS });
      if (state.used > 0) await takeLimit(row.quota, { limit: state.used, windowSeconds: DAY_SECONDS, cost: -1 });
      return true;
    }
  } catch (err) {
    await logEvent("warn", "creators.report", "Could not return a creator report allowance", { error: describeError(err) }, "creator_report_refund_failed");
  }
  return false;
}

/* ------------------------------------------------------------------------------------------------
 * Preparing a report (the creator.report job)
 * ---------------------------------------------------------------------------------------------- */

type Holder = { reportId: string; owner: string };

/** Save progress, but only while this attempt still holds the report. */
async function saveProgress(holder: Holder, progress: Progress, now: Date, extra: { creatorId?: string } = {}): Promise<Progress> {
  const next: Progress = { ...progress, owner: holder.owner, updated_at: now.toISOString() };
  const update: { report: Json; creator_id?: string } = { report: toJson(next) };
  if (extra.creatorId) update.creator_id = extra.creatorId;
  const rows = unwrapRows(
    await svc().from("creator_reports").update(update).eq("id", holder.reportId).eq("status", "running").eq("report->>owner", holder.owner).select("id"),
    "save creator report progress",
  );
  if (rows.length === 0) throw new LostOwnership();
  return next;
}

/**
 * Take the report for this attempt. A queued report is claimed; a running one is taken over only
 * when the attempt holding it has ended (this job is being retried) or stopped moving.
 */
async function claim(row: ReportRow, ctx: JobContext, now: Date): Promise<{ holder: Holder; progress: Progress } | null> {
  const owner = `${ctx.job.id}:${ctx.job.attempts}`;
  const holder = { reportId: row.id, owner };
  const progress = readProgress(row.report) ?? newProgress(null, new Date(row.created_at));
  const next: Progress = { ...progress, owner, stage: progress.stage === "queued" ? "collecting" : progress.stage, updated_at: now.toISOString() };

  if (row.status === "queued") {
    const rows = unwrapRows(
      await svc().from("creator_reports").update({ status: "running", report: toJson(next) }).eq("id", row.id).eq("status", "queued").select("id"),
      "claim creator report",
    );
    return rows.length > 0 ? { holder, progress: next } : null;
  }
  if (row.status !== "running") return null;

  const last = Date.parse(progress.updated_at);
  const stale = !Number.isFinite(last) || now.getTime() - last >= STALE_MS;
  if (ctx.job.attempts <= 1 && !stale) return null;
  let query = svc().from("creator_reports").update({ report: toJson(next) }).eq("id", row.id).eq("status", "running");
  query = progress.owner ? query.eq("report->>owner", progress.owner) : query;
  const rows = unwrapRows(await query.select("id"), "take over creator report");
  return rows.length > 0 ? { holder, progress: next } : null;
}

/** Put the report back in the queue for the job's next attempt, keeping everything already paid for. */
async function requeue(holder: Holder, progress: Progress, now: Date): Promise<void> {
  const next: Progress = { ...progress, owner: null, updated_at: now.toISOString() };
  await svc().from("creator_reports").update({ status: "queued", report: toJson(next) }).eq("id", holder.reportId).eq("status", "running").eq("report->>owner", holder.owner);
}

/** Mark the report failed with a customer-safe message and return the allowance. Runs once (compare-and-set). */
async function failReport(holder: Holder, row: ReportRow, progress: Progress, message: ((refunded: boolean) => string) | string, now: Date): Promise<boolean> {
  const claimed = unwrapRows(
    await svc()
      .from("creator_reports")
      // The visitor's bucket is only needed for the refund below: it is not kept on a finished row.
      .update({ status: "failed", completed_at: now.toISOString(), report: toJson({ ...progress, owner: null, quota: null, updated_at: now.toISOString() }) })
      .eq("id", holder.reportId)
      .eq("status", "running")
      .eq("report->>owner", holder.owner)
      .select("id"),
    "fail creator report",
  );
  if (claimed.length === 0) return false;
  const refunded = await returnAllowance({ requestedBy: row.requested_by, createdAt: new Date(row.created_at), quota: progress.quota }, now);
  const text = typeof message === "string" ? message : message(refunded);
  await svc().from("creator_reports").update({ error: text }).eq("id", holder.reportId);
  return true;
}

/** Time allowed between creating a report and queueing its job (see requestCreatorReport). */
const ABANDON_GRACE_MS = 5 * 60_000;

type OpenReport = { id: string; status: string; created_at: string; requested_by: string | null; report?: Json | null };

/**
 * Reports still queued or running whose job is no longer live — it ran out of time on its last
 * attempt (the queue parks such a job without calling the handler again), or an operator cancelled
 * it — would wait forever, keep the allowance, and block the requester from asking again. They are
 * marked failed with a customer-safe message and the allowance is returned (compare-and-set, so
 * this happens once). Returns the ids settled this way.
 */
async function settleAbandoned(rows: readonly OpenReport[], now: Date): Promise<Set<string>> {
  const settled = new Set<string>();
  const open = rows.filter((r) => (r.status === "queued" || r.status === "running") && now.getTime() - Date.parse(r.created_at) >= ABANDON_GRACE_MS);
  if (open.length === 0) return settled;
  const jobs = unwrapRows(
    await svc()
      .from("jobs")
      .select("dedupe_key")
      .in("dedupe_key", open.map((r) => `creator-report:${r.id}`))
      .in("status", ["queued", "running"]),
    "find creator report jobs",
  );
  const live = new Set(jobs.map((j) => j.dedupe_key));
  for (const row of open) {
    if (live.has(`creator-report:${row.id}`)) continue;
    const progress = readProgress(row.report ?? null);
    const update: { status: string; completed_at: string; report?: Json } = { status: "failed", completed_at: now.toISOString() };
    if (progress) update.report = toJson({ ...progress, owner: null, quota: null, updated_at: now.toISOString() });
    const claimed = unwrapRows(
      await svc()
        .from("creator_reports")
        .update(update)
        .eq("id", row.id)
        .in("status", ["queued", "running"])
        .select("id"),
      "settle abandoned creator report",
    );
    if (claimed.length === 0) continue;
    const refunded = await returnAllowance({ requestedBy: row.requested_by, createdAt: new Date(row.created_at), quota: progress?.quota ?? null }, now);
    await svc().from("creator_reports").update({ error: failedMessage(refunded) }).eq("id", row.id);
    await logEvent("warn", "creators.report", "A creator report whose job had ended was marked failed", { reportId: row.id }, "creator_report_abandoned");
    settled.add(row.id);
  }
  return settled;
}

export type CreatorReportJobResult = { status: "complete" | "failed" | "skipped"; reason?: string };

/**
 * The creator.report job. Idempotent: a finished report is left alone, a report another attempt
 * holds is left to it, and every paid step's result is stored before the next one starts.
 *
 * Errors: a retryable failure puts the report back in the queue (finished steps are kept) and
 * rethrows so the job is retried; a failure that will not be retried marks the report failed with
 * a customer-safe message and returns the allowance. If only the written assessment fails on the
 * last attempt, the report completes without it.
 */
export async function runCreatorReport(reportId: string, ctx: JobContext): Promise<CreatorReportJobResult> {
  const now = new Date();
  if (!isUuid(reportId)) return { status: "skipped", reason: "invalid_id" };
  const rows: ReportRow[] = unwrapRows(await svc().from("creator_reports").select(REPORT_COLUMNS).eq("id", reportId).limit(1), "load creator report");
  const row = rows[0];
  if (!row) return { status: "skipped", reason: "missing" };
  if (row.status === "complete" || row.status === "failed") return { status: "skipped", reason: row.status };

  const claimed = await claim(row, ctx, now);
  if (!claimed) return { status: "skipped", reason: "held_elsewhere" };
  const { holder } = claimed;
  let progress = claimed.progress;

  const handle = parseHandle(row.handle);
  if (!handle) {
    await failReport(holder, row, progress, failedMessage, now);
    return { status: "failed", reason: "invalid_handle" };
  }

  const policy = ctx.policy;
  const call: CallContext = { origin: callOrigin(row.requested_via), userId: row.requested_by, runId: null, jobId: ctx.job.id, signal: ctx.signal };
  const windowDays = policy.qualification.baselineWindowDays;
  const windowStart = new Date(now.getTime() - windowDays * DAY_MS);
  const today = now.toISOString().slice(0, 10);

  try {
    // 1. Collect: the library when it is fresh, otherwise one timeline read.
    if (!progress.collected) {
      const collected = await collectTimeline({ reportId, handle, call, policy, now, today, windowDays, windowStart });
      progress = await saveProgress(holder, { ...progress, stage: "collecting", collected }, now);
      await ctx.extendLease();
    }
    const collected = progress.collected as Collected;

    // 2. The account must exist and be readable.
    const creator = await loadCreatorRecord(handle);
    if (!creator || creator.status !== "active") throw new ReportFailure(notFoundMessage(handle));

    // One profile read at most, when the follower count is still unknown and the profile is old.
    if (!collected.profile_checked) {
      await checkProfile({ reportId, handle, call, policy, now, today, creator, collected });
      progress = await saveProgress(holder, { ...progress, stage: "measuring", collected: { ...collected, profile_checked: true } }, now, { creatorId: creator.id });
      await ctx.extendLease();
    }

    // 3–5. Measure: baseline, assessment, statistics, grade, evidence.
    let measured = progress.measured;
    if (!measured) {
      measured = await measure({ handle, policy, now, windowDays, windowStart, timelineCallId: collected.timeline_call_id });
      progress = await saveProgress(holder, { ...progress, stage: "writing", measured }, now, { creatorId: creator.id });
      await ctx.extendLease();
    }

    // 6. Wording.
    const wording = await writeAssessment({ reportId, measured, call, policy, today, ctx });

    // 7. Save.
    const final: CreatorReport = {
      ...measured,
      assessment: wording.assessment,
      limitations: wording.assessment ? measured.limitations : [...measured.limitations, WORDING_UNAVAILABLE],
      generated_at: now.toISOString(),
    };
    const saved = await finishReport(holder, creator.id, final, now);
    if (!saved) return { status: "skipped", reason: "held_elsewhere" };
    // A billing problem must still reach the worker, which pauses paid background work.
    if (wording.billing) throw wording.billing;
    return { status: "complete" };
  } catch (err) {
    if (err instanceof LostOwnership) return { status: "skipped", reason: "held_elsewhere" };
    if (err instanceof ReportFailure) {
      await failReport(holder, row, progress, err.customerMessage, now);
      return { status: "failed", reason: "not_found" };
    }
    if (err instanceof ProviderError && err.isBilling && (await isComplete(reportId))) throw err;
    if (isRetryable(err) && !ctx.isLastAttempt) {
      await requeue(holder, progress, now);
      throw err;
    }
    const failed = await failReport(holder, row, progress, failedMessage, now);
    if (failed) await logEvent("warn", "creators.report", "A creator report could not be completed", { reportId, error: describeError(err) }, "creator_report_failed");
    throw err instanceof Error ? err : new FatalError(describeError(err));
  }
}

async function isComplete(reportId: string): Promise<boolean> {
  const rows = unwrapRows(await svc().from("creator_reports").select("status").eq("id", reportId).limit(1), "check creator report");
  return rows[0]?.status === "complete";
}

type StepContext = {
  reportId: string;
  handle: string;
  call: CallContext;
  policy: Policy;
  now: Date;
  today: string;
};

async function collectTimeline(input: StepContext & { windowDays: number; windowStart: Date }): Promise<Collected> {
  const { handle, policy, now } = input;
  const at = now.toISOString();
  const record = await loadCreatorRecord(handle);
  if (record && isBlocked(record.status)) throw new ReportFailure(notFoundMessage(handle));

  const creator = await getCreatorByHandle(handle);
  if (creator) {
    const [baseline, posts] = await Promise.all([getLatestBaseline(creator.id), listCreatorPosts(creator.id, { since: input.windowStart, limit: REPORT_POST_LIMIT })]);
    const measured = posts.filter((p) => COMPARABLE.has(p.postType) && p.metrics.views !== null && p.observedAt !== null).length;
    if (baseline && baseline.baseline.reliability === "reliable" && isBaselineFresh(baseline, policy, now) && measured >= LIBRARY_REUSE_MIN_MEASURED) {
      return { at, reused_library: true, fetched: false, timeline_call_id: null, profile_checked: false };
    }
  }

  const result = await fetchTimeline(input.call, {
    model: policy.models.search,
    today: input.today,
    handle,
    sinceDays: input.windowDays,
    maxPosts: TIMELINE_MAX_POSTS,
    maxTurns: TIMELINE_MAX_TURNS,
  });
  await addCost(input.reportId, result.costUsd);
  const ingested = await ingestOutcome({
    outcome: result.data,
    callId: result.callId,
    source: "timeline",
    discoveredVia: "creator_report",
    policy,
    now,
    notBefore: input.windowStart,
    onlyHandle: handle,
    recordOutcome: recordCallOutcome,
  });
  return { at, reused_library: false, fetched: result.data.usable && ingested.stored && ingested.creatorIds.length > 0, timeline_call_id: result.callId, profile_checked: false };
}

async function checkProfile(input: StepContext & { creator: CreatorRecord; collected: Collected }): Promise<void> {
  const { creator, policy, now } = input;
  // Nothing came back from the account just now: a profile read would not make a report possible.
  if (!input.collected.fetched && !input.collected.reused_library) return;
  if (creator.followers !== null) return;
  const profileAt = creator.profile_observed_at ? Date.parse(creator.profile_observed_at) : Number.NaN;
  if (Number.isFinite(profileAt) && now.getTime() - profileAt < policy.cache.profileFreshDays * DAY_MS) return;

  const result = await fetchProfile(input.call, { model: policy.models.search, today: input.today, handle: input.handle });
  await addCost(input.reportId, result.costUsd);
  await ingestOutcome({
    outcome: result.data,
    callId: result.callId,
    source: "profile",
    discoveredVia: "creator_report",
    policy,
    now,
    onlyHandle: input.handle,
    recordOutcome: recordCallOutcome,
  });
}

function toGradePost(post: LibraryPost): GradePost {
  return {
    id: post.id,
    postedAt: post.postedAt,
    observedAt: post.observedAt,
    postType: post.postType,
    mediaType: post.mediaType,
    metrics: post.metrics,
    assessment: post.assessment,
  };
}

async function measure(input: { handle: string; policy: Policy; now: Date; windowDays: number; windowStart: Date; timelineCallId: string | null }): Promise<CreatorReport> {
  const { handle, policy, now } = input;
  const creator = await loadCreatorRecord(handle);
  if (!creator || creator.status !== "active") throw new ReportFailure(notFoundMessage(handle));

  const baseline = await recomputeBaseline(creator.id, { policy, now, providerCallId: input.timelineCallId });
  const posts = await listCreatorPosts(creator.id, { since: input.windowStart, limit: REPORT_POST_LIMIT });
  if (posts.length === 0) throw new ReportFailure(notFoundMessage(handle));

  // One qualification engine, live rules.
  const assessments = await assessPosts(
    posts.map((p) => p.id),
    { topicId: null, policy, now },
  );
  await touchCreatorCounters([creator.id]);
  const current: LibraryPost[] = posts.map((p) => {
    const a = assessments.get(p.id);
    return a ? { ...p, assessment: a, classification: a.classification, score: a.score, assessedAt: now } : p;
  });

  const history = await followerHistory(creator.id);
  const followersObservedAt = creator.followers_observed_at ? new Date(creator.followers_observed_at) : null;
  const stats = computeCreatorStats({
    posts: current.map(toGradePost),
    followers: creator.followers,
    followersObservedAt,
    followerHistory: history.map((p) => ({ observedAt: p.observedAt, followers: p.followers })),
    baseline: {
      reliability: baseline.baseline.reliability,
      sampleSize: baseline.baseline.sampleSize,
      medianViews: baseline.baseline.medianViews,
      windowDays: baseline.baseline.windowDays,
      computedAt: baseline.baseline.computedAt,
    },
    windowDays: input.windowDays,
    settleHours: policy.qualification.baselineMinAgeHours,
    now,
  });
  const graded = gradeFromStats(stats, { minSample: policy.qualification.baselineMinSample });

  // Evidence: proven examples first, then early signals. Never "Low reach".
  const rows = current.map((p) => toEvidenceRow(p, null)).filter((r): r is EvidenceRow => r !== null);
  let picked = pickEvidence(rows, { examples: TOP_POSTS, emerging: TOP_POSTS, context: 0, maxPerCreator: TOP_POSTS }).slice(0, TOP_POSTS);
  if (picked.length === 0) picked = pickEvidence(rows, { examples: 0, emerging: 0, context: 3, maxPerCreator: 3 });
  const evidence = await buildEvidenceItems(picked);

  let observed = followersObservedAt?.getTime() ?? Number.NEGATIVE_INFINITY;
  for (const p of current) if (p.observedAt && p.observedAt.getTime() > observed) observed = p.observedAt.getTime();

  const report: CreatorReport = {
    version: 1,
    handle: creator.handle,
    profile: {
      handle: creator.handle,
      display_name: creator.display_name,
      bio: creator.bio,
      followers: stats.follower_count,
      following: typeof creator.following === "number" && creator.following >= 0 ? creator.following : null,
      followers_observed_at: stats.followers_observed_at,
      url: profileLink(creator.handle),
    },
    grade: graded.grade,
    score: graded.score,
    grade_reason: graded.reason,
    dimensions: graded.dimensions,
    stats,
    top_posts: evidence,
    assessment: null,
    limitations: reportLimitations({
      stats,
      gradeReason: graded.reason,
      provenShown: evidence.filter((e) => e.role === "example").length,
      emergingShown: evidence.filter((e) => e.role === "emerging").length,
    }),
    observed_at: new Date(Number.isFinite(observed) ? observed : now.getTime()).toISOString(),
    generated_at: now.toISOString(),
  };
  const checked = CreatorReportSchema.safeParse(report);
  if (!checked.success) throw new FatalError("The measured creator report did not match its contract", { code: "invalid_creator_report", cause: checked.error });
  return checked.data;
}

async function writeAssessment(input: {
  reportId: string;
  measured: CreatorReport;
  call: CallContext;
  policy: Policy;
  today: string;
  ctx: JobContext;
}): Promise<{ assessment: CreatorAssessment | null; billing: ProviderError | null }> {
  const { measured } = input;
  const writing = statsForWriting(measured.stats, { grade: measured.grade, score: measured.score });
  try {
    const result = await gradeCreator(input.call, {
      model: input.policy.models.synthesis,
      today: input.today,
      handle: measured.profile.handle,
      profile: { display_name: measured.profile.display_name, bio: measured.profile.bio, followers: measured.profile.followers },
      stats: writing,
      evidence: measured.top_posts,
    });
    await addCost(input.reportId, result.costUsd);
    const enforced = enforceAssessment(result.data, { evidence: measured.top_posts, support: supportForReport(measured.top_posts, measured.stats, writing) });
    return { assessment: enforced.assessment, billing: null };
  } catch (err) {
    // Retried while attempts remain; on the last attempt the measured part stands on its own.
    if (isRetryable(err) && !input.ctx.isLastAttempt) throw err;
    return { assessment: null, billing: err instanceof ProviderError && err.isBilling ? err : null };
  }
}

/** Store the finished report, then the public summary on the creator and any ranking entry. */
async function finishReport(holder: Holder, creatorId: string, report: CreatorReport, now: Date): Promise<boolean> {
  const done = unwrapRows(
    await svc()
      .from("creator_reports")
      .update({ status: "complete", report: toJson(report), completed_at: now.toISOString(), error: null, creator_id: creatorId })
      .eq("id", holder.reportId)
      .eq("status", "running")
      .eq("report->>owner", holder.owner)
      .select("id"),
    "save creator report",
  );
  if (done.length === 0) return false;

  // The public summary: newest report wins, and it never says who asked.
  unwrap(
    await svc()
      .from("creators")
      .update({ grade: toJson(publicGradeSummary(report)), grade_updated_at: report.generated_at })
      .eq("id", creatorId)
      .or(`grade_updated_at.is.null,grade_updated_at.lt."${report.generated_at}"`),
    "store public grade summary",
  );
  await refreshRankingEntry(creatorId, { grade: report.grade, score: report.score, now });
  return true;
}

/* ------------------------------------------------------------------------------------------------
 * Reading reports
 * ---------------------------------------------------------------------------------------------- */

function toStatus(value: string): CreatorReportStatus {
  return value === "running" || value === "complete" || value === "failed" ? value : "queued";
}

function toView(row: ViewRow): CreatorReportView {
  const status = toStatus(row.status);
  if (status === "complete") {
    const report = parseCreatorReport(row.report);
    if (report) return { id: row.id, handle: report.handle, status, stage: null, createdAt: row.created_at, completedAt: row.completed_at, error: null, report };
    return { id: row.id, handle: row.handle, status: "failed", stage: null, createdAt: row.created_at, completedAt: row.completed_at, error: failedMessage(false), report: null };
  }
  if (status === "failed") {
    return { id: row.id, handle: row.handle, status, stage: null, createdAt: row.created_at, completedAt: row.completed_at, error: row.error ?? failedMessage(false), report: null };
  }
  const progress = readProgress(row.report);
  return {
    id: row.id,
    handle: row.handle,
    status,
    stage: STAGE_LABEL[progress?.stage ?? "queued"],
    createdAt: row.created_at,
    completedAt: null,
    error: null,
    report: null,
  };
}

/**
 * One report: the viewer's own, or a visitor's report (no account) opened by its unguessable id
 * within 24 hours. Anything else — including another customer's report — is null.
 */
export async function getCreatorReport(viewer: Actor | null, reportId: string, opts: { now?: Date } = {}): Promise<CreatorReportView | null> {
  if (!isUuid(reportId)) return null;
  const now = opts.now ?? new Date();
  const load = async (): Promise<ViewRow | null> => {
    if (viewer) {
      const own: ViewRow[] = unwrapRows(
        await viewer.db.from("creator_reports").select(VIEW_COLUMNS).eq("id", reportId).eq("requested_by", viewer.userId).limit(1),
        "load own creator report",
      );
      if (own[0]) return own[0];
    }
    const since = new Date(now.getTime() - VISITOR_READ_HOURS * HOUR_MS).toISOString();
    const visitor: ViewRow[] = unwrapRows(
      await svc()
        .from("creator_reports")
        .select(VIEW_COLUMNS)
        .eq("id", reportId)
        .is("requested_by", null)
        .neq("requested_via", "agent")
        .gte("created_at", since)
        .limit(1),
      "load visitor creator report",
    );
    return visitor[0] ?? null;
  };
  const row = await load();
  if (!row) return null;
  // A report whose job has ended would otherwise show "in progress" for ever.
  if ((await settleAbandoned([row], now)).has(row.id)) {
    const settled = await load();
    return settled ? toView(settled) : null;
  }
  return toView(row);
}

const CursorSchema = z.object({
  c: z.string().regex(/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}(?::?\d{2})?)$/),
  i: z.string().regex(UUID),
});

function encodeCursor(createdAt: string, id: string): string {
  return Buffer.from(JSON.stringify({ c: createdAt, i: id }), "utf8").toString("base64url");
}

function decodeCursor(cursor: string | null | undefined): { c: string; i: string } | null {
  if (typeof cursor !== "string" || cursor === "" || cursor.length > 300) return null;
  try {
    const parsed = CursorSchema.safeParse(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

const GRADES = new Set<string>(["A", "B", "C", "D"]);

/** The customer's own reports, newest first. */
export async function listCreatorReports(actor: Actor, opts: { limit?: number; cursor?: string | null; now?: Date } = {}): Promise<CreatorReportList> {
  const now = opts.now ?? new Date();
  const limit = Math.min(Math.max(Math.floor(Number.isFinite(opts.limit) ? (opts.limit as number) : 20), 1), 100);
  const after = decodeCursor(opts.cursor);
  let query = actor.db
    .from("creator_reports")
    .select("id, handle, status, created_at, grade:report->>grade, score:report->>score")
    .eq("requested_by", actor.userId);
  if (after) query = query.or(`created_at.lt."${after.c}",and(created_at.eq."${after.c}",id.lt.${after.i})`);
  const rows = unwrapRows(await query.order("created_at", { ascending: false }).order("id", { ascending: false }).limit(limit + 1), "list creator reports");

  const page = rows.slice(0, limit);
  const settled = await settleAbandoned(
    page.map((r) => ({ id: r.id, status: r.status, created_at: r.created_at, requested_by: actor.userId })),
    now,
  );
  const items: CreatorReportSummary[] = page.map((r) => {
    const status = settled.has(r.id) ? "failed" : toStatus(r.status);
    const grade = status === "complete" && typeof r.grade === "string" && GRADES.has(r.grade) ? (r.grade as GradeLetter) : null;
    const score = status === "complete" && r.score !== null && r.score !== undefined && Number.isFinite(Number(r.score)) ? Number(r.score) : null;
    return { id: r.id, handle: r.handle, status, grade, score, createdAt: r.created_at };
  });
  const last = page[page.length - 1];
  return { items, nextCursor: rows.length > limit && last ? encodeCursor(last.created_at, last.id) : null };
}
