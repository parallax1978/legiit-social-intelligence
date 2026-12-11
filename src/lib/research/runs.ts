import "server-only";
import { z } from "zod";
import { svc, unwrap, unwrapOne, unwrapRows } from "@/lib/supabase/service";
import type { Database, Json } from "@/lib/supabase/database.types";
import type { Classification } from "@/lib/intel/types";
import type { Policy } from "@/lib/settings/policy";
import type { SearchLeads } from "@/lib/xai/types";
import {
  AngleSchema,
  BriefSchema,
  ProgressStepSchema,
  ReportSchema,
  RunQualitySchema,
  RunStatsSchema,
  type Angle,
  type Brief,
  type ProgressStep,
  type Report,
  type RunPhase,
  type RunQuality,
  type RunStats,
  type RunStatus,
} from "./types";
import {
  MissionSchema,
  RunPolicySchema,
  SessionContextSchema,
  StrategySchema,
  emptySessionContext,
  emptyStrategy,
  snapshotPolicy,
  type DepthName,
  type Mission,
  type RunPolicy,
  type SessionContext,
  type Strategy,
} from "./context";

/**
 * Storage of research runs: the run row itself, its search angles, its evidence set and the
 * creators it profiles. Every engine step (plan, search, evaluate, baseline, synthesize) and the
 * background sweeps go through this module, so the rules of the state machine live in one place:
 *
 *   - Phase changes are compare-and-set (`transition`): a step that lost a race, or that runs a
 *     second time after a retry, sees `false` and exits quietly.
 *   - Totals that several jobs write at the same moment (cost, counters, progress lines) are
 *     updated atomically in the database (`recordProgress` → intel.run_update).
 *   - A finished, failed or cancelled run is never modified again.
 *
 * Service-role access: callers are background jobs, or request code that has ALREADY checked
 * that the run belongs to the customer it is acting for.
 */

type RunRow = Database["intel"]["Tables"]["research_runs"]["Row"];
type SearchDbRow = Database["intel"]["Tables"]["run_searches"]["Row"];
type RunPostDbRow = Database["intel"]["Tables"]["run_posts"]["Row"];
type RunCreatorDbRow = Database["intel"]["Tables"]["run_creators"]["Row"];

export type RunOrigin = "user" | "agent" | "api" | "mcp" | "extension" | "admin";

export type RunError = { code: string; message: string };

export type Run = {
  id: string;
  sessionId: string | null;
  /** Null for background research. */
  userId: string | null;
  origin: RunOrigin;
  mission: Mission | null;
  topicId: string | null;
  question: string;
  depthName: DepthName;
  brief: Brief | null;
  /** Settings frozen when the run started (null only for rows written before snapshots existed). */
  policy: RunPolicy | null;
  status: RunStatus;
  phase: RunPhase;
  round: number;
  progress: ProgressStep[];
  stats: RunStats;
  strategy: Strategy;
  report: Report | null;
  quality: RunQuality | null;
  costUsd: number;
  error: RunError | null;
  notifyOnComplete: boolean;
  notifiedAt: Date | null;
  viewedAt: Date | null;
  createdAt: Date;
  startedAt: Date | null;
  completedAt: Date | null;
  heartbeatAt: Date | null;
};

const RUN_PHASES: readonly RunPhase[] = ["planning", "searching", "evaluating", "refining", "verifying", "writing", "done"];
const RUN_STATUSES: readonly RunStatus[] = ["queued", "running", "complete", "partial", "failed", "cancelled"];
const ErrorSchema = z.object({ code: z.string(), message: z.string() });

function date(value: string | null): Date | null {
  return value ? new Date(value) : null;
}

function asJson(value: unknown): Json {
  // Values written here are plain JSON-serialisable objects built by our own code.
  return JSON.parse(JSON.stringify(value)) as Json;
}

function asJsonObject(value: unknown): NonNullable<Json> {
  return asJson(value) as NonNullable<Json>;
}

export function emptyStats(): RunStats {
  return RunStatsSchema.parse({});
}

export function mapRun(row: RunRow): Run {
  const mission = MissionSchema.safeParse(row.mission);
  const policy = RunPolicySchema.safeParse(row.policy);
  const brief = BriefSchema.safeParse(row.brief);
  const progress = z.array(ProgressStepSchema).safeParse(row.progress);
  const stats = RunStatsSchema.safeParse(row.stats);
  const strategy = StrategySchema.safeParse(row.strategy);
  const report = ReportSchema.safeParse(row.report);
  const quality = RunQualitySchema.safeParse(row.quality);
  const error = ErrorSchema.safeParse(row.error);
  const status = RUN_STATUSES.includes(row.status as RunStatus) ? (row.status as RunStatus) : "failed";
  const phase = RUN_PHASES.includes(row.phase as RunPhase) ? (row.phase as RunPhase) : "done";
  const depthFromRow: DepthName = row.depth === "quick" || row.depth === "deep" ? row.depth : "standard";

  return {
    id: row.id,
    sessionId: row.session_id,
    userId: row.user_id,
    origin: row.origin as RunOrigin,
    mission: mission.success ? mission.data : null,
    topicId: row.topic_id,
    question: row.question,
    depthName: policy.success ? policy.data.depthName : mission.success ? "background" : depthFromRow,
    brief: brief.success ? brief.data : null,
    policy: policy.success ? policy.data : null,
    status,
    phase,
    round: row.round,
    progress: progress.success ? progress.data : [],
    stats: stats.success ? stats.data : emptyStats(),
    strategy: strategy.success ? strategy.data : emptyStrategy(),
    report: report.success ? report.data : null,
    quality: quality.success ? quality.data : null,
    costUsd: Number(row.cost_usd) || 0,
    error: error.success ? error.data : null,
    notifyOnComplete: row.notify_on_complete,
    notifiedAt: date(row.notified_at),
    viewedAt: date(row.viewed_at),
    createdAt: new Date(row.created_at),
    startedAt: date(row.started_at),
    completedAt: date(row.completed_at),
    heartbeatAt: date(row.heartbeat_at),
  };
}

/** A run that may still change. */
export function isLive(run: Pick<Run, "status">): boolean {
  return run.status === "queued" || run.status === "running";
}

/* ------------------------------------------------------------------------------------------------
 * The run row
 * ---------------------------------------------------------------------------------------------- */

export type CreateRunInput = {
  sessionId: string | null;
  userId: string | null;
  origin: RunOrigin;
  question: string;
  depthName: DepthName;
  /** The live operator policy; the relevant parts are frozen onto the run. */
  policy: Policy;
  mission?: Mission | null;
  topicId?: string | null;
  notifyOnComplete?: boolean;
};

/** Insert a queued run. The caller enqueues the `research.plan` job. */
export async function createRun(input: CreateRunInput): Promise<string> {
  const row = unwrapOne(
    await svc()
      .from("research_runs")
      .insert({
        session_id: input.sessionId,
        user_id: input.userId,
        origin: input.origin,
        question: input.question,
        // The column only knows customer depths; the real depth lives in the policy snapshot.
        depth: input.depthName === "background" ? "standard" : input.depthName,
        policy: asJsonObject(snapshotPolicy(input.policy, input.depthName)),
        mission: input.mission ? asJson(input.mission) : null,
        topic_id: input.topicId ?? null,
        notify_on_complete: input.notifyOnComplete ?? false,
        status: "queued",
        phase: "planning",
        round: 0,
      })
      .select("id")
      .single(),
    "create research run",
  );
  return row.id;
}

export async function loadRun(runId: string): Promise<Run | null> {
  const row = unwrap(await svc().from("research_runs").select("*").eq("id", runId).maybeSingle(), "load research run");
  return row ? mapRun(row) : null;
}

/** Move a queued run to running. True when this call made the change. */
export async function beginRun(runId: string): Promise<boolean> {
  const now = new Date().toISOString();
  const rows = unwrapRows(
    await svc()
      .from("research_runs")
      .update({ status: "running", started_at: now, heartbeat_at: now })
      .eq("id", runId)
      .eq("status", "queued")
      .select("id"),
    "begin research run",
  );
  return rows.length === 1;
}

export type RunPatch = {
  brief?: Brief;
  topicId?: string | null;
  strategy?: Strategy;
};

function patchToRow(patch: RunPatch | undefined): Database["intel"]["Tables"]["research_runs"]["Update"] {
  if (!patch) return {};
  const out: Database["intel"]["Tables"]["research_runs"]["Update"] = {};
  if (patch.brief !== undefined) out.brief = asJson(patch.brief);
  if (patch.topicId !== undefined) out.topic_id = patch.topicId;
  if (patch.strategy !== undefined) out.strategy = asJsonObject(patch.strategy);
  return out;
}

/**
 * Compare-and-set phase change of a RUNNING run.
 * Succeeds only when the run is still running, in one of `expect.phases`, and (when given) in
 * `expect.round`. Returns false when another job got there first or the run has ended.
 */
export async function transition(
  runId: string,
  expect: { phases: RunPhase[]; round?: number },
  next: { phase: RunPhase; round?: number; patch?: RunPatch },
): Promise<boolean> {
  const update: Database["intel"]["Tables"]["research_runs"]["Update"] = {
    ...patchToRow(next.patch),
    phase: next.phase,
    heartbeat_at: new Date().toISOString(),
  };
  if (next.round !== undefined) update.round = next.round;

  let query = svc().from("research_runs").update(update).eq("id", runId).eq("status", "running").in("phase", expect.phases);
  if (expect.round !== undefined) query = query.eq("round", expect.round);
  const rows = unwrapRows(await query.select("id"), "advance research run");
  return rows.length === 1;
}

/** Store fields on a live run without changing its phase. */
export async function patchRun(runId: string, patch: RunPatch): Promise<void> {
  const update = patchToRow(patch);
  if (Object.keys(update).length === 0) return;
  unwrap(
    await svc().from("research_runs").update(update).eq("id", runId).in("status", ["queued", "running"]).select("id"),
    "update research run",
  );
}

export type ProgressInput = {
  key: string;
  label: string;
  status: ProgressStep["status"];
  detail?: string | null;
};

/**
 * Atomically add to a run's totals and/or write one progress line. Safe to call from jobs that
 * finish at the same moment. Always refreshes the heartbeat.
 */
export async function recordProgress(
  runId: string,
  update: {
    step?: ProgressInput;
    costUsd?: number;
    /** Counters to add. */
    add?: Partial<RunStats>;
    /** Counters to set to an absolute value. */
    set?: Partial<RunStats>;
  } = {},
): Promise<void> {
  const step = update.step
    ? { key: update.step.key, label: update.step.label, status: update.step.status, detail: update.step.detail ?? null, at: new Date().toISOString() }
    : null;
  unwrap(
    await svc().rpc("run_update", {
      p_run: runId,
      p_cost: update.costUsd ?? 0,
      p_stats_add: update.add ? asJson(update.add) : undefined,
      p_stats_set: update.set ? asJson(update.set) : undefined,
      p_step: step ? asJson(step) : undefined,
    }),
    "record research progress",
  );
}

export async function heartbeat(runId: string): Promise<void> {
  await recordProgress(runId);
}

/**
 * Close a run with its report. Compare-and-set: only a running run can be finished, and only once.
 * `complete` = the evidence met its targets; `partial` = an honest report on thinner evidence.
 */
export async function finishRun(
  runId: string,
  result: { status: "complete" | "partial"; report: Report | null; quality: RunQuality },
): Promise<boolean> {
  const now = new Date().toISOString();
  const rows = unwrapRows(
    await svc()
      .from("research_runs")
      .update({
        status: result.status,
        phase: "done",
        report: result.report ? asJson(result.report) : null,
        quality: asJson(result.quality),
        completed_at: now,
        heartbeat_at: now,
      })
      .eq("id", runId)
      .eq("status", "running")
      .select("id"),
    "finish research run",
  );
  return rows.length === 1;
}

/**
 * Mark a live run as failed. `message` is shown to the customer: plain words, no internals.
 * True when this call made the change.
 */
export async function failRun(runId: string, error: RunError): Promise<boolean> {
  const now = new Date().toISOString();
  const rows = unwrapRows(
    await svc()
      .from("research_runs")
      .update({ status: "failed", phase: "done", error: asJson(error), completed_at: now, heartbeat_at: now })
      .eq("id", runId)
      .in("status", ["queued", "running"])
      .select("id"),
    "fail research run",
  );
  return rows.length === 1;
}

/** Cancel a live run. Jobs for it exit at their next check. True when this call made the change. */
export async function cancelRunRow(runId: string): Promise<boolean> {
  const now = new Date().toISOString();
  const rows = unwrapRows(
    await svc()
      .from("research_runs")
      .update({ status: "cancelled", phase: "done", completed_at: now })
      .eq("id", runId)
      .in("status", ["queued", "running"])
      .select("id"),
    "cancel research run",
  );
  return rows.length === 1;
}

/** Live runs whose heartbeat is older than `staleBefore` (candidates for recovery). */
export async function findStalledRuns(staleBefore: Date, limit = 50, offset = 0): Promise<Run[]> {
  const rows = unwrapRows(
    await svc()
      .from("research_runs")
      .select("*")
      .in("status", ["queued", "running"])
      .or(`heartbeat_at.lt.${staleBefore.toISOString()},and(heartbeat_at.is.null,created_at.lt.${staleBefore.toISOString()})`)
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .range(offset, offset + limit - 1),
    "find stalled research runs",
  );
  return rows.map(mapRun);
}

/* ------------------------------------------------------------------------------------------------
 * Search angles (run_searches)
 * ---------------------------------------------------------------------------------------------- */

export type SearchStatus = "queued" | "running" | "done" | "failed" | "reused" | "skipped";

export type RunSearch = {
  id: string;
  runId: string;
  round: number;
  lens: string | null;
  angle: Angle;
  status: SearchStatus;
  providerCallId: string | null;
  fingerprint: string | null;
  candidates: number | null;
  newPosts: number | null;
  relevant: number | null;
  qualified: number | null;
  notes: string | null;
  leads: SearchLeads | null;
  error: string | null;
  createdAt: Date;
  finishedAt: Date | null;
};

const LeadsSchema = z.object({
  next_queries: z.array(z.string()).default([]),
  related_topics: z.array(z.string()).default([]),
  creators: z.array(z.string()).default([]),
});

function mapSearch(row: SearchDbRow): RunSearch | null {
  const angle = AngleSchema.safeParse(row.angle);
  if (!angle.success) return null;
  const leads = LeadsSchema.safeParse(row.leads);
  return {
    id: row.id,
    runId: row.run_id,
    round: row.round,
    lens: row.lens,
    angle: angle.data,
    status: row.status as SearchStatus,
    providerCallId: row.provider_call_id,
    fingerprint: row.fingerprint,
    candidates: row.candidates,
    newPosts: row.new_posts,
    relevant: row.relevant,
    qualified: row.qualified,
    notes: row.notes,
    leads: leads.success ? leads.data : null,
    error: row.error,
    createdAt: new Date(row.created_at),
    finishedAt: date(row.finished_at),
  };
}

/**
 * Record the angles of one round. `status` lets the planner store an angle as already settled
 * ("reused" when an equivalent recent search supplied its posts, "skipped" when it was dropped).
 */
export async function insertSearches(
  runId: string,
  round: number,
  items: { angle: Angle; status?: SearchStatus; fingerprint?: string | null; candidates?: number | null; notes?: string | null }[],
): Promise<RunSearch[]> {
  if (items.length === 0) return [];
  const now = new Date().toISOString();
  const rows = unwrapRows(
    await svc()
      .from("run_searches")
      .insert(
        items.map((item) => {
          const status = item.status ?? "queued";
          return {
            run_id: runId,
            round,
            lens: item.angle.lens,
            angle: asJsonObject(item.angle),
            status,
            fingerprint: item.fingerprint ?? null,
            candidates: item.candidates ?? null,
            notes: item.notes ?? null,
            finished_at: status === "queued" || status === "running" ? null : now,
          };
        }),
      )
      .select("*"),
    "record search angles",
  );
  return rows.map(mapSearch).filter((s): s is RunSearch => s !== null);
}

export async function loadSearches(runId: string, round?: number): Promise<RunSearch[]> {
  let query = svc().from("run_searches").select("*").eq("run_id", runId);
  if (round !== undefined) query = query.eq("round", round);
  const rows = unwrapRows(await query.order("created_at", { ascending: true }), "load search angles");
  return rows.map(mapSearch).filter((s): s is RunSearch => s !== null);
}

export async function loadSearch(searchId: string): Promise<RunSearch | null> {
  const row = unwrap(await svc().from("run_searches").select("*").eq("id", searchId).maybeSingle(), "load search angle");
  return row ? mapSearch(row) : null;
}

/**
 * Claim a queued (or interrupted) angle for execution. False when it is already settled, so a
 * job that runs twice does not search twice.
 */
export async function claimSearch(searchId: string): Promise<boolean> {
  const rows = unwrapRows(
    await svc().from("run_searches").update({ status: "running" }).eq("id", searchId).in("status", ["queued", "running"]).select("id"),
    "claim search angle",
  );
  return rows.length === 1;
}

export type SearchResultPatch = {
  status: Exclude<SearchStatus, "queued" | "running">;
  providerCallId?: string | null;
  fingerprint?: string | null;
  candidates?: number | null;
  newPosts?: number | null;
  notes?: string | null;
  leads?: SearchLeads | null;
  /** Short, log-safe reason. Never post text or customer wording. */
  error?: string | null;
};

export async function settleSearch(searchId: string, patch: SearchResultPatch): Promise<void> {
  const update: Database["intel"]["Tables"]["run_searches"]["Update"] = {
    status: patch.status,
    finished_at: new Date().toISOString(),
  };
  if (patch.providerCallId !== undefined) update.provider_call_id = patch.providerCallId;
  if (patch.fingerprint !== undefined) update.fingerprint = patch.fingerprint;
  if (patch.candidates !== undefined) update.candidates = patch.candidates;
  if (patch.newPosts !== undefined) update.new_posts = patch.newPosts;
  if (patch.notes !== undefined) update.notes = patch.notes ? patch.notes.slice(0, 2000) : null;
  if (patch.leads !== undefined) update.leads = patch.leads ? asJson(patch.leads) : null;
  if (patch.error !== undefined) update.error = patch.error ? patch.error.slice(0, 300) : null;
  unwrap(await svc().from("run_searches").update(update).eq("id", searchId).select("id"), "settle search angle");
}

/** Store how many of an angle's posts turned out on-topic / proven (after evaluation). */
export async function setSearchYield(items: { searchId: string; relevant: number; qualified: number }[]): Promise<void> {
  await Promise.all(
    items.map(async (item) => {
      unwrap(
        await svc().from("run_searches").update({ relevant: item.relevant, qualified: item.qualified }).eq("id", item.searchId).select("id"),
        "store search yield",
      );
    }),
  );
}

/** True when no angle of the round is still queued or running. */
export async function roundSettled(runId: string, round: number): Promise<boolean> {
  const result = await svc()
    .from("run_searches")
    .select("id", { count: "exact", head: true })
    .eq("run_id", runId)
    .eq("round", round)
    .in("status", ["queued", "running"]);
  if (result.error) throw new Error(`count open search angles: ${result.error.message}`);
  return (result.count ?? 0) === 0;
}

/* ------------------------------------------------------------------------------------------------
 * Evidence set (run_posts)
 * ---------------------------------------------------------------------------------------------- */

export type RunPostRole = "example" | "discussion" | "rejected";

export type RunPost = {
  runId: string;
  postId: string;
  source: "live" | "library";
  round: number;
  searchId: string | null;
  /** Relevance to THIS question (0–1). Null until judged. */
  relevance: number | null;
  relevanceReason: string | null;
  /** The post's class when this run last measured it. */
  classification: Classification | null;
  role: RunPostRole | null;
  rejectReason: string | null;
  rank: number | null;
  alias: string | null;
};

function mapRunPost(row: RunPostDbRow): RunPost {
  return {
    runId: row.run_id,
    postId: row.post_id,
    source: row.source === "library" ? "library" : "live",
    round: row.round,
    searchId: row.search_id,
    relevance: row.relevance === null ? null : Number(row.relevance),
    relevanceReason: row.relevance_reason,
    classification: (row.classification as Classification | null) ?? null,
    role: (row.role as RunPostRole | null) ?? null,
    rejectReason: row.reject_reason,
    rank: row.rank,
    alias: row.alias,
  };
}

const BATCH = 200;

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * Attach posts to a run. A post already attached keeps its first source, round and judgement.
 * Returns how many were newly attached.
 */
export async function attachPosts(
  runId: string,
  items: { postId: string; source: "live" | "library"; round: number; searchId?: string | null }[],
): Promise<number> {
  const seen = new Set<string>();
  const unique = items.filter((item) => (seen.has(item.postId) ? false : (seen.add(item.postId), true)));
  let added = 0;
  for (const batch of chunks(unique, BATCH)) {
    const rows = unwrapRows(
      await svc()
        .from("run_posts")
        .upsert(
          batch.map((item) => ({
            run_id: runId,
            post_id: item.postId,
            source: item.source,
            round: item.round,
            search_id: item.searchId ?? null,
          })),
          { onConflict: "run_id,post_id", ignoreDuplicates: true },
        )
        .select("post_id"),
      "attach posts to research run",
    );
    added += rows.length;
  }
  return added;
}

export async function loadRunPosts(runId: string): Promise<RunPost[]> {
  const out: RunPost[] = [];
  // PostgREST caps a response at 1000 rows; page explicitly.
  for (let from = 0; ; from += 1000) {
    const rows = unwrapRows(
      await svc()
        .from("run_posts")
        .select("*")
        .eq("run_id", runId)
        .order("created_at", { ascending: true })
        .order("post_id", { ascending: true })
        .range(from, from + 999),
      "load research evidence",
    );
    out.push(...rows.map(mapRunPost));
    if (rows.length < 1000) break;
  }
  return out;
}

/**
 * Write judgements, class snapshots, ranks or aliases back onto evidence rows.
 * Pass the rows as loaded with the changed fields replaced; unchanged fields are written as they are.
 */
export async function saveRunPosts(items: RunPost[]): Promise<void> {
  for (const batch of chunks(items, BATCH)) {
    unwrap(
      await svc()
        .from("run_posts")
        .upsert(
          batch.map((item) => ({
            run_id: item.runId,
            post_id: item.postId,
            source: item.source,
            round: item.round,
            search_id: item.searchId,
            relevance: item.relevance,
            relevance_reason: item.relevanceReason ? item.relevanceReason.slice(0, 300) : null,
            classification: item.classification,
            role: item.role,
            reject_reason: item.rejectReason,
            rank: item.rank,
            alias: item.alias,
          })),
          { onConflict: "run_id,post_id" },
        )
        .select("post_id"),
      "save research evidence",
    );
  }
}

/* ------------------------------------------------------------------------------------------------
 * Creators being profiled (run_creators)
 * ---------------------------------------------------------------------------------------------- */

export type BaselineStatus = "pending" | "running" | "done" | "failed" | "reused" | "skipped";

export type RunCreator = {
  runId: string;
  creatorId: string;
  baselineStatus: BaselineStatus;
  baselineId: string | null;
};

function mapRunCreator(row: RunCreatorDbRow): RunCreator {
  return {
    runId: row.run_id,
    creatorId: row.creator_id,
    baselineStatus: row.baseline_status as BaselineStatus,
    baselineId: row.baseline_id,
  };
}

/** Register creators for a baseline check. Returns the ids that were newly registered. */
export async function addRunCreators(runId: string, creatorIds: string[]): Promise<string[]> {
  const unique = [...new Set(creatorIds)];
  if (unique.length === 0) return [];
  const rows = unwrapRows(
    await svc()
      .from("run_creators")
      .upsert(
        unique.map((creatorId) => ({ run_id: runId, creator_id: creatorId, baseline_status: "pending" })),
        { onConflict: "run_id,creator_id", ignoreDuplicates: true },
      )
      .select("creator_id"),
    "register creators for baseline checks",
  );
  return rows.map((r) => r.creator_id);
}

export async function loadRunCreators(runId: string): Promise<RunCreator[]> {
  const rows = unwrapRows(await svc().from("run_creators").select("*").eq("run_id", runId), "load profiled creators");
  return rows.map(mapRunCreator);
}

export async function settleRunCreator(
  runId: string,
  creatorId: string,
  patch: { status: BaselineStatus; baselineId?: string | null },
): Promise<void> {
  const update: Database["intel"]["Tables"]["run_creators"]["Update"] = { baseline_status: patch.status };
  if (patch.baselineId !== undefined) update.baseline_id = patch.baselineId;
  unwrap(
    await svc().from("run_creators").update(update).eq("run_id", runId).eq("creator_id", creatorId).select("creator_id"),
    "settle baseline check",
  );
}

/** True when no baseline check of the run is still pending or running. */
export async function baselinesSettled(runId: string): Promise<boolean> {
  const result = await svc()
    .from("run_creators")
    .select("creator_id", { count: "exact", head: true })
    .eq("run_id", runId)
    .in("baseline_status", ["pending", "running"]);
  if (result.error) throw new Error(`count open baseline checks: ${result.error.message}`);
  return (result.count ?? 0) === 0;
}

/* ------------------------------------------------------------------------------------------------
 * Conversation memory and customer focus (read by the planner, written by the report writer)
 * ---------------------------------------------------------------------------------------------- */

export async function loadSessionContext(sessionId: string): Promise<SessionContext> {
  const row = unwrap(
    await svc().from("research_sessions").select("context").eq("id", sessionId).maybeSingle(),
    "load conversation memory",
  );
  const parsed = SessionContextSchema.safeParse(row?.context ?? {});
  return parsed.success ? parsed.data : emptySessionContext();
}

export async function saveSessionContext(sessionId: string, context: SessionContext, topicId?: string | null): Promise<void> {
  const update: Database["intel"]["Tables"]["research_sessions"]["Update"] = { context: asJsonObject(context) };
  if (topicId) {
    const row = unwrap(
      await svc().from("research_sessions").select("topic_ids").eq("id", sessionId).maybeSingle(),
      "load conversation topics",
    );
    const existing = row?.topic_ids ?? [];
    if (!existing.includes(topicId)) update.topic_ids = [...existing, topicId];
  }
  unwrap(await svc().from("research_sessions").update(update).eq("id", sessionId).select("id"), "save conversation memory");
}

/**
 * One short paragraph about what a customer does, used only to interpret their questions and
 * tailor writing. Private: never copy it into shared rows, ledgers or logs.
 */
export async function loadFocus(userId: string | null): Promise<string | null> {
  if (!userId) return null;
  const row = unwrap(
    await svc().from("profiles").select("focus, business_context").eq("user_id", userId).maybeSingle(),
    "load customer focus",
  );
  if (!row) return null;
  const focus = row.focus;
  if (focus && typeof focus === "object" && !Array.isArray(focus)) {
    const summary = focus["summary"];
    if (typeof summary === "string" && summary.trim()) return summary.trim().slice(0, 800);
  }
  const raw = row.business_context?.trim();
  return raw ? raw.slice(0, 800) : null;
}
