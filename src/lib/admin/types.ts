/**
 * Contracts of the operator console (`/admin`) and its data layer (`src/lib/admin`).
 *
 * Pure: types and constants only, safe to import from client components.
 * The console is the one place where operational words (jobs, queue, provider, model) are used.
 */
import type { Policy } from "@/lib/settings/policy";

/* ------------------------------------------------------------------------------------------------
 * Results of console actions
 * ---------------------------------------------------------------------------------------------- */

/** What a console form gets back from its server action (`useActionState`). */
export type ActionResult = {
  status: "idle" | "ok" | "error";
  /** One plain line for the operator. */
  message?: string;
  /** Per-field problems, keyed by the input's `name`. */
  fieldErrors?: Record<string, string>;
  /** Submitted values to put back into the form after an error. */
  values?: Record<string, string>;
};

export const IDLE_RESULT: ActionResult = { status: "idle" };

/* ------------------------------------------------------------------------------------------------
 * Money
 * ---------------------------------------------------------------------------------------------- */

/**
 * Provider spend, always kept in two separate amounts that are never added together silently:
 * `measured` is what the provider reported for each request; `estimated` was priced by us from the
 * published rates because the provider reported nothing.
 */
export type Spend = { measured: number; estimated: number };

export const ZERO_SPEND: Spend = { measured: 0, estimated: 0 };

/** One row of a cost table. */
export type CostLine = {
  key: string;
  label: string;
  /** Optional second line (e.g. an account's email, an agent's key). */
  note?: string | null;
  calls: number;
  failedCalls: number;
  spend: Spend;
  /** Requests whose cost nobody knows (no provider figure, no published price). */
  unpricedCalls?: number;
};

export type DaySpend = { day: string; calls: number; failedCalls: number; spend: Spend };

/** A figure divided by a count of useful results; null when nothing was produced. */
export type UnitCost = { spend: Spend; count: number; perUnit: Spend | null };

export type CostReport = {
  generatedAt: string;
  windowDays: number;
  /** UTC days, oldest first, every day of the window present. */
  days: DaySpend[];
  totals: {
    today: Spend;
    last7Days: Spend;
    last30Days: Spend;
    monthToDate: Spend;
  };
  calls30Days: number;
  failedCalls30Days: number;
  unpricedCalls30Days: number;
  byModel: CostLine[];
  byOperation: CostLine[];
  /** Customer research / background agents / system, plus the raw origins under each group. */
  byOriginGroup: CostLine[];
  byOrigin: CostLine[];
  byAgent: CostLine[];
  byCustomer: CostLine[];
  bySession: CostLine[];
  perCompletedReport: UnitCost;
  perNewPost: UnitCost;
  perNewCreator: UnitCost;
  /**
   * `calls` is the ledger's own count. The split of their cost and the reasons come from reading
   * the failed rows one by one; `partial` is true when there were too many to read them all.
   */
  failedOperations: { calls: number; spend: Spend; unpricedCalls: number; topCodes: { code: string; calls: number }[]; partial: boolean };
  searchReuse: {
    /** Searches answered from earlier research in the window vs. searches paid for again. */
    window: { reused: number; paid: number; rate: number | null };
    /** Whole-history counters of the search ledger. */
    ledger: { reused: number; paid: number; rate: number | null; fingerprints: number; capped: boolean };
  };
  duplicates: { newPosts: number; duplicatePosts: number; rate: number | null };
  /** Next 30 days at the daily average of the last 7 complete days. */
  projection30Days: { spend: Spend; basisDays: number };
};

/* ------------------------------------------------------------------------------------------------
 * Health
 * ---------------------------------------------------------------------------------------------- */

export type CheckState = "ok" | "warn" | "error" | "off";

export type HealthCheck = {
  key: "database" | "provider" | "email" | "scheduler" | "worker";
  label: string;
  state: CheckState;
  /** One plain line: what we observed. */
  detail: string;
  /** When the observation was made (ISO), if it is not "now". */
  observedAt?: string | null;
};

export type ConfigItem = {
  key: string;
  label: string;
  present: boolean;
  /** What stops working while it is missing (or what it is for when present). */
  effect: string;
  /** Missing this is a problem in production, not just a disabled extra. */
  required: boolean;
};

export type SystemEventView = {
  id: number;
  level: "info" | "warn" | "error";
  source: string;
  code: string | null;
  message: string;
  detail: string | null;
  at: string;
};

export type Heartbeat = { at: string; summary: Record<string, unknown> } | null;

export type HealthView = {
  checks: HealthCheck[];
  config: ConfigItem[];
  /** Configuration problems reported by the environment module itself (never values). */
  configNotes: string[];
  events: SystemEventView[];
};

/* ------------------------------------------------------------------------------------------------
 * Overview
 * ---------------------------------------------------------------------------------------------- */

export type PauseInForce = { key: string; label: string; detail: string; since: string | null; by: string | null };

export type OverviewView = {
  generatedAt: string;
  health: HealthCheck[];
  spend: { today: Spend; last7Days: Spend; last30Days: Spend };
  queue: { waiting: number; running: number; held: number; failed24h: number; oldestWaitingAt: string | null };
  pauses: PauseInForce[];
  events: SystemEventView[];
  preset: string;
};

/* ------------------------------------------------------------------------------------------------
 * Queue
 * ---------------------------------------------------------------------------------------------- */

export type QueueKindRow = {
  kind: string;
  queued: number;
  running: number;
  failed: number;
  dead: number;
  done24h: number;
  cancelled24h: number;
  oldestQueuedAt: string | null;
};

export type FailedJobView = {
  id: string;
  kind: string;
  status: "failed" | "dead";
  attempts: number;
  maxAttempts: number;
  /** Short error code when the stored error carries one, otherwise null. */
  code: string | null;
  error: string | null;
  finishedAt: string | null;
  runId: string | null;
  lens: string | null;
  background: boolean;
};

export type LiveRunView = {
  id: string;
  origin: string;
  depth: string;
  status: string;
  phase: string;
  round: number;
  /** Generic subject name for background sweeps; never the customer's question. */
  topic: string | null;
  createdAt: string;
  heartbeatAt: string | null;
  costUsd: number;
  liveJobs: number;
};

export type QueueView = {
  generatedAt: string;
  kinds: QueueKindRow[];
  totals: { queued: number; running: number; held: number; readyNotHeld: number };
  oldestWaiting: { kind: string; createdAt: string; runAt: string } | null;
  holds: { paid: boolean; background: boolean; lenses: string[] };
  failed: FailedJobView[];
  liveRuns: LiveRunView[];
};

/* ------------------------------------------------------------------------------------------------
 * Agents
 * ---------------------------------------------------------------------------------------------- */

export type AgentView = {
  key: string;
  name: string;
  description: string;
  category: "lens" | "system";
  paid: boolean;
  enabled: boolean;
  paused: boolean;
  intervalMinutes: number;
  lastRunAt: string | null;
  /** System agents: their next tick. Lens agents: the earliest topic pass that is not yet due. */
  nextDueAt: string | null;
  /** Lens agents: active topics whose pass is due now (null for system agents). */
  topicsDue: number | null;
  lastStatus: string | null;
  lastError: string | null;
  lastRun: { status: string; startedAt: string; finishedAt: string | null; costUsd: number; summary: Record<string, unknown> } | null;
  runs24h: number;
  liveJobs: number;
  cost30Days: Spend;
};

/* ------------------------------------------------------------------------------------------------
 * Customers
 * ---------------------------------------------------------------------------------------------- */

export type AllowanceUse = { kind: string; label: string; used: number };

export type CustomerView = {
  userId: string;
  /** Shown to operators only. */
  email: string | null;
  emailVerified: boolean | null;
  accountCreatedAt: string | null;
  firstSeenAt: string;
  lastSeenAt: string | null;
  onboarding: string;
  runsThisMonth: number;
  costThisMonth: Spend;
  allowancesToday: AllowanceUse[];
  referrals: { total: number; verified: number };
  isOperator: boolean;
};

export type CustomersView = { generatedAt: string; page: number; pageSize: number; total: number; customers: CustomerView[] };

/* ------------------------------------------------------------------------------------------------
 * Data
 * ---------------------------------------------------------------------------------------------- */

export type RemovalRequestView = {
  id: string;
  kind: "post" | "creator";
  reference: string;
  requesterEmail: string | null;
  reason: string | null;
  status: string;
  createdAt: string;
  resolvedAt: string | null;
};

export type TopicView = {
  id: string;
  name: string;
  slug: string;
  status: string;
  origin: string;
  demand: number;
  followers: number;
  posts: number;
  qualifiedPosts: number;
  lastSweepAt: string | null;
  activeFindings: number;
};

export type QuarantinedPostView = {
  id: string;
  platformPostId: string;
  url: string;
  handle: string | null;
  status: string;
  reason: string | null;
  updatedAt: string;
  /** False when the console must not put it back (its creator was removed or set aside). */
  releasable: boolean;
  /** Why it cannot be released, in one plain line (null when it can). */
  heldBecause: string | null;
};

export type DataView = {
  generatedAt: string;
  removals: { open: number; items: RemovalRequestView[]; decisionsAvailable: boolean };
  topics: TopicView[];
  topicCounts: Record<string, number>;
  quarantined: QuarantinedPostView[];
};

/* ------------------------------------------------------------------------------------------------
 * Controls
 * ---------------------------------------------------------------------------------------------- */

export type PolicyChange = { path: string; label: string; from: unknown; to: unknown };

export type PresetView = {
  key: "balanced" | "deep" | "growth";
  name: string;
  summary: string;
  current: boolean;
  /** What applying it would change, field by field (pauses are always kept). */
  changes: PolicyChange[];
  intervalChanges: { key: string; name: string; from: number; to: number }[];
};

export type AuditEntryView = {
  id: number;
  at: string;
  /** Operator email, "System" for automatic changes. */
  who: string;
  action: string;
  /** Plain description of what changed. */
  what: string;
};

/** An agent as the Controls page needs it: switches and schedule only. */
export type AgentControl = {
  key: string;
  name: string;
  category: "lens" | "system";
  paid: boolean;
  enabled: boolean;
  paused: boolean;
  intervalMinutes: number;
  /** What the currently selected preset would set (null when the preset does not schedule it). */
  presetIntervalMinutes: number | null;
};

export type ControlsView = {
  generatedAt: string;
  /** The policy in force (the stored document completed with defaults). */
  policy: Policy;
  presets: PresetView[];
  agents: AgentControl[];
  pauses: PauseInForce[];
  audit: AuditEntryView[];
};
