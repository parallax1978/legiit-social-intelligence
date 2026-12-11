import "server-only";
import {
  cleanTopicName,
  getTopic,
  identifyingReference,
  linkTopics,
  refreshTopicCounters,
  rememberWorkingQueries,
  resolveTopic,
  sameSubject,
  topicNameKey,
  touchCreatorCounters,
} from "@/lib/corpus";
import type { LibraryTopic } from "@/lib/corpus/types";
import { FatalError, describeError } from "@/lib/errors";
import { logEvent } from "@/lib/events";
import { cleanText } from "@/lib/intel/validate";
import { countLiveJobs, enqueue } from "@/lib/jobs/queue";
import { markAgentRun } from "@/lib/jobs/scheduler";
import { PRIORITY } from "@/lib/jobs/types";
import { enqueueRunJob, runJobKey } from "@/lib/research/dispatch";
import { loadRunEvidence } from "@/lib/research/evidence";
import { finishRun, loadRun, loadSearches, recordProgress, type Run } from "@/lib/research/runs";
import type { RunQuality } from "@/lib/research/types";
import type { Policy } from "@/lib/settings/policy";
import { getPolicy } from "@/lib/settings/store";
import { svc, unwrap, unwrapRows } from "@/lib/supabase/service";
import type { LensKey } from "@/lib/xai/types";
import { analysisOrder, normaliseLenses } from "./lens-map";
import { sweepJobKey } from "./requests";

/**
 * Topic sweeps: background research that makes the library grow on its own.
 *
 *   planSweeps   — every scheduler tick: which topics are due, within the cycle and capacity limits.
 *   finishSweep  — when collection is over (phase "writing"): related subjects, working queries,
 *                  then one lens.analyze job per lens.
 *   advanceSweep — after every lens: start the late lenses once the others are done, and close the
 *                  run when every lens has recorded its pass.
 *
 * A sweep is an ordinary research run with origin "agent" and no customer. Everything here is
 * idempotent: any step may run twice, at the same moment, or after a crash.
 */

/** intel.settings row holding the time of the last sweep planning pass. */
export const SWEEP_CYCLE_KEY = "sweep_cycle";

const LIVE_RUN = ["queued", "running"] as const;
const LIVE_JOB = ["queued", "running"] as const;
const FINISHED_AGENT_RUN = ["ok", "empty", "error", "skipped"] as const;
const LENS_JOB_ATTEMPTS = 3;

/* ------------------------------------------------------------------------------------------------
 * Planning
 * ---------------------------------------------------------------------------------------------- */

/** Sweeps in flight: background research runs not yet finished, plus sweep requests still queued. */
export async function countLiveSweeps(): Promise<number> {
  const runs = await svc().from("research_runs").select("id", { count: "exact", head: true }).eq("origin", "agent").in("status", [...LIVE_RUN]);
  unwrap(runs, "count live sweeps");
  const jobs = await countLiveJobs({ kind: "sweep.start" });
  return (runs.count ?? 0) + jobs;
}

/** Topics that already have a sweep request waiting or starting. */
async function topicsWithQueuedSweep(): Promise<Set<string>> {
  const rows = unwrapRows(await svc().from("jobs").select("payload, dedupe_key").eq("kind", "sweep.start").in("status", [...LIVE_JOB]).limit(1000), "list queued sweeps");
  const out = new Set<string>();
  for (const row of rows) {
    const payload = row.payload;
    if (payload && typeof payload === "object" && !Array.isArray(payload)) {
      const topicId = (payload as Record<string, unknown>).topicId;
      if (typeof topicId === "string") out.add(topicId);
    }
    if (row.dedupe_key?.startsWith("sweep:")) out.add(row.dedupe_key.slice("sweep:".length));
  }
  return out;
}

/**
 * Claim this cycle's planning pass: a compare-and-set on one intel.settings row. Exactly one of
 * several simultaneous callers gets true; nobody gets true again until `cycleMinutes` have passed.
 */
export async function claimSweepCycle(now: Date, cycleMinutes: number): Promise<boolean> {
  const at = now.toISOString();
  const cutoff = new Date(now.getTime() - Math.max(cycleMinutes, 0) * 60_000).toISOString();
  const db = svc();
  const updated = unwrapRows(
    await db.from("settings").update({ value: { last: at }, updated_at: at }).eq("key", SWEEP_CYCLE_KEY).lte("updated_at", cutoff).select("key"),
    "claim sweep cycle",
  );
  if (updated.length === 1) return true;

  const existing = unwrap(await db.from("settings").select("key").eq("key", SWEEP_CYCLE_KEY).maybeSingle(), "read sweep cycle");
  if (existing) return false;
  const inserted = await db.from("settings").insert({ key: SWEEP_CYCLE_KEY, value: { last: at }, updated_at: at });
  if (!inserted.error) return true;
  if (inserted.error.code === "23505") return false; // someone else created it a moment ago
  unwrap(inserted, "create sweep cycle");
  return false;
}

/**
 * Queue the sweeps that are due. Called by the scheduler every minute; returns how many sweeps it
 * queued. Nothing is planned while background work is paused, more often than once per cycle, or
 * beyond the number of sweeps allowed to run at once.
 */
export async function planSweeps(now: Date, policy: Policy): Promise<number> {
  if (policy.pauses.allBackground || policy.pauses.allPaidBackground) return 0;
  const perCycle = Math.floor(policy.background.topicsPerCycle);
  if (perCycle <= 0) return 0;

  const live = await countLiveSweeps();
  const room = Math.min(perCycle, Math.floor(policy.background.maxConcurrentSweeps) - live);
  if (room <= 0) return 0;

  const queued = await topicsWithQueuedSweep();
  const due = unwrapRows(
    await svc().rpc("due_topic_lenses", { p_now: now.toISOString(), p_min_demand: policy.background.minDemand, p_limit: room + queued.size }),
    "find topics due for research",
  );
  const picks = due
    .filter((d) => !queued.has(d.topic_id))
    .map((d) => ({ topicId: d.topic_id, lenses: normaliseLenses(d.lenses ?? []) }))
    .filter((d) => d.lenses.length > 0)
    .slice(0, room);
  if (picks.length === 0) return 0;
  if (!(await claimSweepCycle(now, policy.background.cycleMinutes))) return 0;

  let planned = 0;
  for (const pick of picks) {
    await enqueue(
      "sweep.start",
      { topicId: pick.topicId, lenses: pick.lenses, reason: "scheduled" },
      { dedupeKey: sweepJobKey(pick.topicId), background: true, paid: true, priority: PRIORITY.background, maxAttempts: 2 },
    );
    planned++;
  }
  return planned;
}

/* ------------------------------------------------------------------------------------------------
 * Lens progress of a sweep
 * ---------------------------------------------------------------------------------------------- */

type MissionRun = Run & { mission: NonNullable<Run["mission"]> };

/** "settled" = the lens recorded its pass for this run (or its job ended); "live" = its job is waiting or running. */
export type LensState = "settled" | "live" | "none";

function isMissionRun(run: Run | null): run is MissionRun {
  return run !== null && run.origin === "agent" && run.mission !== null;
}

function missionTopicId(run: MissionRun): string {
  return run.topicId ?? run.mission.topic_id;
}

/** True when this lens recorded its pass for this run. */
export async function lensFinished(runId: string, lens: string): Promise<boolean> {
  const [state, runs] = await Promise.all([
    svc().from("topic_lens_state").select("lens").eq("last_run_id", runId).eq("lens", lens).limit(1),
    svc().from("agent_runs").select("id").eq("run_id", runId).eq("agent", lens).in("status", [...FINISHED_AGENT_RUN]).eq("summary->>final", "true").limit(1),
  ]);
  return unwrapRows(state, "read lens state").length > 0 || unwrapRows(runs, "read lens runs").length > 0;
}

/** Where each lens of a sweep stands. */
export async function lensStates(runId: string, lenses: readonly LensKey[]): Promise<Map<LensKey, LensState>> {
  const out = new Map<LensKey, LensState>(lenses.map((l) => [l, "none"]));
  if (lenses.length === 0) return out;
  const keys = lenses.map((l) => runJobKey.lens(runId, l));
  const [stateRows, runRows, jobRows] = await Promise.all([
    svc().from("topic_lens_state").select("lens").eq("last_run_id", runId).in("lens", [...lenses]),
    svc().from("agent_runs").select("agent").eq("run_id", runId).in("agent", [...lenses]).in("status", [...FINISHED_AGENT_RUN]).eq("summary->>final", "true"),
    svc().from("jobs").select("dedupe_key, status").eq("kind", "lens.analyze").eq("run_id", runId).in("dedupe_key", keys),
  ]);
  const finished = new Set<string>([
    ...unwrapRows(stateRows, "read lens state").map((r) => r.lens),
    ...unwrapRows(runRows, "read lens runs").map((r) => r.agent),
  ]);
  const jobs = unwrapRows(jobRows, "read lens jobs");
  for (const lens of lenses) {
    if (finished.has(lens)) {
      out.set(lens, "settled");
      continue;
    }
    const mine = jobs.filter((j) => j.dedupe_key === runJobKey.lens(runId, lens));
    if (mine.some((j) => (LIVE_JOB as readonly string[]).includes(j.status))) out.set(lens, "live");
    // A job that ended without recording its pass (it failed for good) must not hold the sweep open.
    else if (mine.length > 0) out.set(lens, "settled");
  }
  return out;
}

type LensAgent = { key: string; enabled: boolean; paused: boolean; intervalMinutes: number };

export async function loadLensAgents(keys: readonly string[]): Promise<Map<string, LensAgent>> {
  const out = new Map<string, LensAgent>();
  if (keys.length === 0) return out;
  const rows = unwrapRows(
    await svc().from("agents").select("key, enabled, paused, interval_minutes").eq("category", "lens").in("key", [...keys]),
    "load lens agents",
  );
  for (const r of rows) out.set(r.key, { key: r.key, enabled: r.enabled, paused: r.paused, intervalMinutes: r.interval_minutes });
  return out;
}

/**
 * Queue one lens of a sweep, or record it as skipped when its agent is switched off.
 * A paused agent's job is queued all the same: the worker holds it until the agent is resumed.
 * Never queues a lens that already has (or had) a job for this run.
 */
async function startLens(run: MissionRun, lens: LensKey, agent: LensAgent | undefined): Promise<"queued" | "skipped" | "exists"> {
  const key = runJobKey.lens(run.id, lens);
  const existing = unwrapRows(await svc().from("jobs").select("id").eq("dedupe_key", key).eq("run_id", run.id).limit(1), "check lens job");
  if (existing.length > 0) return "exists";
  const topicId = missionTopicId(run);
  if (!agent || !agent.enabled) {
    await markAgentRun(lens, "skipped", { final: true, note: "This lens is switched off." }, 0, null, { topicId, runId: run.id });
    return "skipped";
  }
  await enqueueRunJob(run, "lens.analyze", { runId: run.id, topicId, lens }, { dedupeKey: key, lens, maxAttempts: LENS_JOB_ATTEMPTS });
  return "queued";
}

/* ------------------------------------------------------------------------------------------------
 * Advancing and closing a sweep
 * ---------------------------------------------------------------------------------------------- */

export type AdvanceState = "waiting" | "late_started" | "done";

/**
 * Move a sweep on after a lens has finished (idempotent; safe to call from every lens job):
 * once every first lens has recorded its pass, the late lenses are queued; once every lens has,
 * the run is closed and the library's counters are refreshed.
 */
export async function advanceSweep(runId: string, now: Date): Promise<{ state: AdvanceState }> {
  const run = await loadRun(runId);
  if (!isMissionRun(run) || run.status !== "running") return { state: "done" };
  if (run.phase !== "writing") return { state: "waiting" };

  const { first, late } = analysisOrder(run.mission.lenses);
  const all = [...first, ...late];
  const states = await lensStates(run.id, all);
  const settled = (lens: LensKey): boolean => states.get(lens) === "settled";

  let state: AdvanceState = "waiting";
  if (first.every(settled)) {
    const startable = late.filter((lens) => states.get(lens) === "none");
    if (startable.length > 0) {
      const agents = await loadLensAgents(startable);
      for (const lens of startable) {
        const outcome = await startLens(run, lens, agents.get(lens));
        if (outcome === "queued") state = "late_started";
        states.set(lens, outcome === "skipped" ? "settled" : "live");
      }
    }
  }

  if (all.every(settled)) {
    await closeSweep(run, now);
    return { state: "done" };
  }
  return { state };
}

/** What the sweep's lenses wrote, from their run history. */
async function sweepTally(runId: string): Promise<{ created: number; confirmed: number }> {
  const rows = unwrapRows(await svc().from("agent_runs").select("summary").eq("run_id", runId).eq("summary->>final", "true"), "read sweep results");
  let created = 0;
  let confirmed = 0;
  for (const row of rows) {
    const s = row.summary;
    if (!s || typeof s !== "object" || Array.isArray(s)) continue;
    const rec = s as Record<string, unknown>;
    if (typeof rec.findings_new === "number") created += rec.findings_new;
    if (typeof rec.findings_updated === "number") confirmed += rec.findings_updated;
  }
  return { created, confirmed };
}

/** The outcome of a sweep's collection, in the run's quality terms. Pure. */
export function sweepQuality(strategy: Pick<Run["strategy"], "lastDecision" | "stopReason">): { status: "complete" | "partial"; quality: RunQuality } {
  const decision = strategy.lastDecision;
  const short = decision ? !decision.sufficient : strategy.stopReason !== null;
  const limitations = decision && decision.gaps.length > 0 ? decision.gaps : strategy.stopReason ? [strategy.stopReason] : [];
  return { status: short ? "partial" : "complete", quality: { sufficient: !short, reasons: decision?.reasons ?? [], limitations } };
}

async function closeSweep(run: MissionRun, now: Date): Promise<boolean> {
  const { status, quality } = sweepQuality(run.strategy);
  const tally = await sweepTally(run.id);
  await recordProgress(run.id, {
    step: { key: "sweep:findings", label: "Writing findings", status: "done", detail: `${tally.created} new, ${tally.confirmed} confirmed` },
  });
  const closed = await finishRun(run.id, { status, report: null, quality });
  if (!closed) return false;

  const topicId = missionTopicId(run);
  try {
    const policy = await getPolicy();
    await refreshTopicCounters(topicId, { minRelevance: policy.sources.minRelevance });
    const evidence = await loadRunEvidence(run.id, { minRelevance: policy.sources.minRelevance });
    await touchCreatorCounters([...new Set(evidence.map((row) => row.post.creatorId))]);
  } catch (err) {
    // The sweep's work is done; counters are refreshed again by the next sweep.
    await logEvent("warn", "agents", "Library counters could not be refreshed after a sweep", { runId: run.id, topicId, error: describeError(err) }, "sweep_counters_failed");
  }
  await logEvent("info", "agents", "Sweep finished", { runId: run.id, topicId, status, created: tally.created, confirmed: tally.confirmed, at: now.toISOString() }, "sweep_finished");
  return true;
}

/* ------------------------------------------------------------------------------------------------
 * Hand-over from collection: sweep.finish
 * ---------------------------------------------------------------------------------------------- */

const MAX_SUBJECT_WORDS = 5;

/**
 * Turn the related subjects suggested during collection into generic subject names: no handles,
 * links, emails or hashtags, no run-together hashtag words, at most five words, nothing that is
 * the swept subject itself, no repeats. Pure.
 */
export function cleanRelatedSubjects(leads: readonly unknown[], topicName: string, max: number): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const ownKey = topicNameKey(topicName);
  for (const lead of leads) {
    if (out.length >= max) break;
    if (typeof lead !== "string") continue;
    const text = cleanText(lead, 200).replace(/\s+/g, " ").trim();
    if (!text || text.includes("#") || text.includes("@")) continue;
    if (identifyingReference(text)) continue;
    // "GrowthHackingTips": hashtag words run together, not a subject name ("YouTube" is fine).
    if (/^(?:[A-Z][a-z0-9]+){3,}$/.test(text)) continue;
    if (text.split(" ").length > MAX_SUBJECT_WORDS) continue;
    let name: string;
    try {
      name = cleanTopicName(text);
    } catch {
      continue;
    }
    if (!/\p{L}/u.test(name)) continue;
    const key = topicNameKey(name);
    if (seen.has(key) || key === ownKey || sameSubject(name, topicName)) continue;
    seen.add(key);
    out.push(name);
  }
  return out;
}

function stepDone(run: Run, key: string): boolean {
  return run.progress.some((step) => step.key === key && step.status === "done");
}

/** Record the sweep's related subjects as candidate topics linked to the swept one. Returns how many were linked. */
async function recordRelatedSubjects(run: MissionRun, topic: LibraryTopic, policy: Policy, leads: readonly string[]): Promise<number> {
  const names = cleanRelatedSubjects(leads, topic.name, Math.max(0, policy.discovery.relatedTopicsPerSweep));
  let linked = 0;
  for (const name of names) {
    let related: LibraryTopic;
    try {
      // A candidate only: promoting topics is the Topic Explorer's decision, never a sweep's.
      related = await resolveTopic({ name, origin: "discovered" });
    } catch (err) {
      if (err instanceof FatalError) continue;
      throw err;
    }
    if (related.id === topic.id || related.status === "merged") continue;
    if (await linkTopics(topic.id, related.id, "related")) linked++;
  }
  return linked;
}

export type FinishSweepResult =
  | { skipped: string }
  | { runId: string; related: number; queries: number; lenses: { lens: LensKey; outcome: "queued" | "skipped" | "exists" | "done" }[]; state: AdvanceState };

/**
 * The hand-over from collection to the lenses. Quietly does nothing unless the run is a sweep that
 * is running and in phase "writing".
 */
export async function finishSweep(runId: string, policy: Policy, now: Date): Promise<FinishSweepResult> {
  const run = await loadRun(runId);
  if (!isMissionRun(run)) return { skipped: "not_a_sweep" };
  if (run.status !== "running") return { skipped: "run_not_running" };
  if (run.phase !== "writing") return { skipped: "not_ready" };

  const topic = await getTopic(missionTopicId(run));
  const searches = await loadSearches(run.id);
  let related = 0;
  let queries = 0;

  if (topic) {
    // 1. Related subjects (once per sweep).
    if (!stepDone(run, "sweep:related")) {
      const leads = searches.flatMap((s) => s.leads?.related_topics ?? []);
      related = await recordRelatedSubjects(run, topic, policy, leads);
      await recordProgress(run.id, {
        step: { key: "sweep:related", label: "Noting related subjects", status: "done", detail: `${related} related ${related === 1 ? "subject" : "subjects"}` },
      });
    }
    // 2. Searches that found at least three on-topic posts are worth repeating next time.
    const working = searches.filter((s) => (s.status === "done" || s.status === "reused") && (s.relevant ?? 0) >= 3).flatMap((s) => s.angle.queries);
    if (working.length > 0) {
      await rememberWorkingQueries(topic.id, working);
      queries = working.length;
    }
  }

  // 3. One analysis job per lens; the late lenses wait for the others (advanceSweep).
  const { first } = analysisOrder(run.mission.lenses);
  const states = await lensStates(run.id, first);
  const agents = await loadLensAgents(first);
  const lenses: { lens: LensKey; outcome: "queued" | "skipped" | "exists" | "done" }[] = [];
  for (const lens of first) {
    if (states.get(lens) !== "none") {
      lenses.push({ lens, outcome: states.get(lens) === "settled" ? "done" : "exists" });
      continue;
    }
    lenses.push({ lens, outcome: await startLens(run, lens, agents.get(lens)) });
  }

  const { state } = await advanceSweep(run.id, now);
  return { runId: run.id, related, queries, lenses, state };
}
