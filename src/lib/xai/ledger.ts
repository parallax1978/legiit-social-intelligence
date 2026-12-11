import "server-only";

/**
 * The provider ledger: one `intel.provider_calls` row for every request made to the research
 * provider — successful, failed or rejected — with who caused it, what it used and what it cost.
 *
 * Two rules shape this file:
 *   - A ledger problem must never lose the result of a paid call. Writes are attempted, a failure
 *     is reported to the operator, and the caller carries on with the id it was given.
 *   - Rows are shared operational data. They hold the searches the model ran and the provider's
 *     own error text — never prompts, customer questions, briefs or business context.
 */
import { createHash, randomUUID } from "node:crypto";
import { describeError } from "@/lib/errors";
import { logEvent } from "@/lib/events";
import { DbError, svc, unwrap } from "@/lib/supabase/service";
import type { UsageSummary } from "./client";
import type { CostSource } from "./pricing";
import type { CallContext, CallOrigin, CallOutcome, Operation, ToolCallRecord } from "./types";

/**
 * ok       — the provider answered and the answer was used (a search that honestly found nothing is ok).
 * error    — the request failed or its answer could not be used (rate limit, overload, timeout,
 *            cut-off stream, unreadable output, no search performed).
 * rejected — the provider refused the request, or it was never sent (bad key, exhausted credits,
 *            invalid request, unknown model, no key configured).
 */
export type CallStatus = "ok" | "error" | "rejected";

/** Exactly the columns written for one request. */
export type LedgerRow = {
  id: string;
  model: string;
  operation: Operation;
  origin: CallOrigin;
  lens: string | null;
  user_id: string | null;
  run_id: string | null;
  job_id: string | null;
  status: CallStatus;
  http_status: number | null;
  error_code: string | null;
  error_message: string | null;
  duration_ms: number;
  input_tokens: number | null;
  cached_input_tokens: number | null;
  output_tokens: number | null;
  reasoning_tokens: number | null;
  search_calls: number | null;
  posts_fetched: number | null;
  users_fetched: number | null;
  tool_calls: ToolCallRecord[] | null;
  cost_usd: number | null;
  cost_ticks: number | null;
  cost_source: CostSource;
  fingerprint: string | null;
  response_id: string | null;
};

/** What a provider implementation reports about one request. */
export type CallRecord = {
  /** Set when the id was fixed before the request was sent (it doubles as the client request id). */
  id?: string;
  operation: Operation;
  model: string;
  status: CallStatus;
  httpStatus?: number | null;
  /** Short machine-readable reason, e.g. "rate_limited", "parse", "no_search_call". */
  errorCode?: string | null;
  /** The provider's or the client's own description of the failure. Never prompt or customer text. */
  errorMessage?: string | null;
  durationMs: number;
  usage?: UsageSummary | null;
  /** Search calls counted from the response when the usage block did not report them. */
  searchCalls?: number | null;
  toolCalls?: ToolCallRecord[] | null;
  costUsd: number | null;
  costTicks?: number | null;
  costSource: CostSource;
  fingerprint?: string | null;
  responseId?: string | null;
  /** The lens this request served, used when the context does not name one. */
  lens?: string | null;
};

export type LedgerWriter = {
  insert(row: LedgerRow): Promise<void>;
  updateOutcome(callId: string, outcome: CallOutcome): Promise<void>;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INT_MAX = 2_147_483_647;
const MAX_TOOL_CALLS = 80;
const MAX_TOOL_ARGUMENTS = 2_000;

function uuidOrNull(value: string | null | undefined): string | null {
  return typeof value === "string" && UUID.test(value) ? value.toLowerCase() : null;
}

function intOrNull(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.min(Math.round(value), INT_MAX);
}

function clip(value: string | null | undefined, max: number): string | null {
  if (typeof value !== "string") return null;
  const flat = value.replace(/\s+/g, " ").trim();
  if (flat === "") return null;
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function cleanToolCalls(calls: ToolCallRecord[] | null | undefined): ToolCallRecord[] | null {
  if (!calls || calls.length === 0) return null;
  return calls.slice(0, MAX_TOOL_CALLS).map((call) => ({
    name: String(call.name).slice(0, 80),
    arguments: String(call.arguments).slice(0, MAX_TOOL_ARGUMENTS),
  }));
}

/** A new provider_calls id. Generated here, not by the database, so it exists before the row does. */
export function newCallId(): string {
  return randomUUID();
}

/** Turn a call report into the row that is stored. Pure. */
export function buildLedgerRow(ctx: CallContext, call: CallRecord): LedgerRow {
  const usage = call.usage ?? null;
  const costUsd = typeof call.costUsd === "number" && Number.isFinite(call.costUsd) && call.costUsd >= 0 ? Math.round(call.costUsd * 1e8) / 1e8 : null;
  const costTicks = typeof call.costTicks === "number" && Number.isFinite(call.costTicks) && call.costTicks >= 0 ? Math.round(call.costTicks) : null;
  return {
    id: uuidOrNull(call.id) ?? newCallId(),
    model: clip(call.model, 120) ?? "unknown",
    operation: call.operation,
    origin: ctx.origin,
    lens: clip(ctx.lens ?? call.lens, 80),
    user_id: uuidOrNull(ctx.userId),
    run_id: uuidOrNull(ctx.runId),
    job_id: uuidOrNull(ctx.jobId),
    status: call.status,
    http_status: intOrNull(call.httpStatus),
    error_code: clip(call.errorCode, 80),
    error_message: clip(call.errorMessage, 500),
    duration_ms: intOrNull(call.durationMs) ?? 0,
    input_tokens: intOrNull(usage?.inputTokens),
    cached_input_tokens: intOrNull(usage?.cachedInputTokens),
    output_tokens: intOrNull(usage?.outputTokens),
    reasoning_tokens: intOrNull(usage?.reasoningTokens),
    search_calls: intOrNull(usage?.searchCalls ?? call.searchCalls),
    posts_fetched: intOrNull(usage?.postsFetched),
    users_fetched: intOrNull(usage?.usersFetched),
    tool_calls: cleanToolCalls(call.toolCalls),
    cost_usd: costUsd,
    cost_ticks: costTicks,
    cost_source: call.costSource,
    fingerprint: clip(call.fingerprint, 120),
    response_id: clip(call.responseId, 120),
  };
}

/* ------------------------------------------------------------------------------------------------
 * Writing
 * ---------------------------------------------------------------------------------------------- */

const databaseWriter: LedgerWriter = {
  async insert(row) {
    const db = svc();
    const first = await db.from("provider_calls").insert(row);
    if (first.error?.code === "23503" && row.user_id !== null) {
      // The account was deleted while its request was running. The cost is still real: keep the row.
      unwrap(await db.from("provider_calls").insert({ ...row, user_id: null }), "record provider call");
      return;
    }
    unwrap(first, "record provider call");
  },
  async updateOutcome(callId, outcome) {
    unwrap(
      await svc()
        .from("provider_calls")
        .update({
          candidates: intOrNull(outcome.candidates),
          new_posts: intOrNull(outcome.newPosts),
          duplicate_posts: intOrNull(outcome.duplicatePosts),
          new_creators: intOrNull(outcome.newCreators),
          rejected_items: intOrNull(outcome.rejectedItems),
        })
        .eq("id", callId),
      "record provider call outcome",
    );
  },
};

let injected: LedgerWriter | null = null;

/** Test hook: replace the database writer (pass null to restore it). Unit tests need no database. */
export function setLedgerWriter(writer: LedgerWriter | null): void {
  injected = writer;
}

function writer(): LedgerWriter {
  return injected ?? databaseWriter;
}

/** Bad data and broken constraints will fail the same way again; a dropped connection may not. */
function worthRetrying(error: unknown): boolean {
  if (!(error instanceof DbError)) return true;
  return !/^(22|23|42)/.test(error.code ?? "");
}

async function attempt(work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (error) {
    if (!worthRetrying(error)) throw error;
    await new Promise((resolve) => setTimeout(resolve, 150));
    await work();
  }
}

/**
 * Record one provider request. Returns the row id (provider_calls.id) — always, even when the
 * write failed: the caller's paid result matters more than the bookkeeping, and the failure is
 * reported to the operator with enough detail to reconstruct the row.
 */
export async function recordCall(ctx: CallContext, call: CallRecord): Promise<string> {
  const row = buildLedgerRow(ctx, call);
  try {
    await attempt(() => writer().insert(row));
  } catch (error) {
    await logEvent(
      "error",
      "xai.ledger",
      "A provider call could not be written to the ledger",
      {
        call_id: row.id,
        operation: row.operation,
        model: row.model,
        origin: row.origin,
        status: row.status,
        run_id: row.run_id,
        job_id: row.job_id,
        cost_usd: row.cost_usd,
        cost_source: row.cost_source,
        input_tokens: row.input_tokens,
        output_tokens: row.output_tokens,
        posts_fetched: row.posts_fetched,
        users_fetched: row.users_fetched,
        response_id: row.response_id,
        error: describeError(error),
      },
      "ledger_write_failed",
    );
  }
  return row.id;
}

/** Write what ingestion made of a response (new posts, duplicates, rejects) back to its ledger row. Never throws. */
export async function recordCallOutcome(callId: string, outcome: CallOutcome): Promise<void> {
  const id = uuidOrNull(callId);
  if (!id) return;
  try {
    await attempt(() => writer().updateOutcome(id, outcome));
  } catch (error) {
    await logEvent("warn", "xai.ledger", "The outcome of a provider call could not be recorded", { call_id: id, error: describeError(error) }, "ledger_outcome_failed");
  }
}

/* ------------------------------------------------------------------------------------------------
 * Fingerprints
 * ---------------------------------------------------------------------------------------------- */

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value === "object" && value !== null) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) sorted[key] = canonical((value as Record<string, unknown>)[key]);
    return sorted;
  }
  return value;
}

/**
 * A stable identity for a request, for reuse and duplicate accounting. It is a one-way hash:
 * nothing about the request can be read back from it.
 */
export function fingerprint(kind: string, parts: unknown): string {
  const digest = createHash("sha256").update(JSON.stringify(canonical(parts))).digest("hex");
  return `${kind}:${digest.slice(0, 40)}`;
}

function normalList(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => value.toLowerCase().replace(/\s+/g, " ").trim()).filter(Boolean))].sort();
}

/**
 * Identity of one discovery search: subject + intent + normalised queries + dates + handle filters.
 * Two angles that would run the same searches share a fingerprint whatever their wording.
 */
export function searchFingerprint(input: {
  topic: string;
  intent: string;
  queries: readonly string[];
  fromDate: string;
  toDate: string;
  allowHandles?: readonly string[];
  excludeHandles?: readonly string[];
  language?: string | null;
}): string {
  return fingerprint("search", {
    topic: input.topic.toLowerCase().replace(/\s+/g, " ").trim(),
    intent: input.intent,
    queries: normalList(input.queries),
    from: input.fromDate,
    to: input.toDate,
    allow: normalList(input.allowHandles ?? []),
    exclude: normalList(input.excludeHandles ?? []),
    language: (input.language ?? "").toLowerCase(),
  });
}
