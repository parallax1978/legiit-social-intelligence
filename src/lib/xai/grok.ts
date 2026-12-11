import "server-only";

/**
 * The real research provider: every operation of `ResearchProvider`, carried out by xAI Grok.
 *
 * Each method follows the same path: build the prompt and the output contract → send ONE request
 * → write its ledger row → hand back validated data. Search-type operations add the server-side
 * X search tool and return a SearchOutcome that says whether the response may be stored at all.
 */
import { ProviderError, type ProviderErrorKind } from "@/lib/errors";
import { canonicalPostUrl, isValidPostId, normalizeHandle, parsePostUrl } from "@/lib/intel/snowflake";
import {
  createResponse,
  extractCitations,
  extractToolCalls,
  extractUsage,
  outputText,
  parseJsonOutput,
  refusalOf,
  stripCitationMarkupDeep,
  XaiError,
  type ReasoningEffort,
  type UsageSummary,
  type XaiRequest,
  type XaiResponse,
  type XSearchTool,
} from "./client";
import { fingerprint, newCallId, recordCall, searchFingerprint, type CallStatus } from "./ledger";
import { priceFor, resolveCost, type CostSource, type ResolvedCost } from "./pricing";
import {
  analysisPrompt,
  answerPrompt,
  briefPrompt,
  contentPrompt,
  gradePrompt,
  lensPrompt,
  planPrompt,
  postsPrompt,
  probePrompt,
  profilePrompt,
  refinementPrompt,
  relevancePrompt,
  renderUserMessage,
  reportPrompt,
  routePrompt,
  searchPrompt,
  timelinePrompt,
  toMessages,
  topicsPrompt,
  type Prompt,
} from "./prompts";
import {
  analysisOutput,
  answerOutput,
  briefOutput,
  contentOutput,
  gradeOutput,
  lensOutput,
  planOutput,
  postsOutput,
  profileOutput,
  refinementOutput,
  relevanceOutput,
  reportOutput,
  routeOutput,
  searchOutput,
  timelineOutput,
  topicsOutput,
  type JsonSchema,
  type OutputDef,
  type SearchWire,
} from "./schemas";
import type { CallContext, LensDraft, LensKey, Operation, OpResult, ResearchProvider, SearchOutcome, ToolCallRecord } from "./types";

/* ------------------------------------------------------------------------------------------------
 * Settings per operation — the one place to tune them
 * ---------------------------------------------------------------------------------------------- */

/**
 * How hard the model thinks. Low where the work is copying or bulk judgement (cheaper and faster,
 * and what xAI's own search examples use); more where the work is planning or writing.
 */
export const REASONING_EFFORT: Record<Operation, ReasoningEffort> = {
  plan: "medium",
  refine: "medium",
  search: "low",
  baseline: "low",
  profile: "low",
  refresh: "low",
  relevance: "low",
  analysis: "low",
  synthesis: "medium",
  route: "low",
  answer: "low",
  content: "medium",
  topics: "low",
  lens: "medium",
  brief: "low",
  grade: "medium",
  probe: "low",
};

/** Upper bound on the visible answer, in tokens. Reasoning and tool calls do not count against it. */
export const MAX_OUTPUT_TOKENS: Record<Operation, number> = {
  plan: 8_000,
  refine: 8_000,
  search: 32_000,
  baseline: 32_000,
  profile: 2_000,
  refresh: 32_000,
  relevance: 8_000,
  analysis: 12_000,
  synthesis: 24_000,
  route: 2_000,
  answer: 8_000,
  content: 24_000,
  topics: 6_000,
  lens: 12_000,
  brief: 6_000,
  grade: 8_000,
  probe: 16,
};

/** Sampling values xAI documents and advises not to stray from. */
const TEMPERATURE = 0.7;
const TOP_P = 0.95;
/** Part of the cache key: change it when prompts change shape, so old cache entries are not reused. */
const PROMPT_VERSION = 1;
const MAX_TURNS_LIMIT = 12;

/**
 * The effort to send for a model, or null when the model takes none.
 * grok-4.3 and the grok-4.20 family document none/low/medium; grok-4.5 has no "xhigh";
 * "none" exists only on grok-4.3; a non-reasoning model has nothing to configure.
 */
export function effortFor(model: string, operation: Operation): ReasoningEffort | null {
  const id = model.trim().toLowerCase();
  if (id.includes("non-reasoning")) return null;
  let effort = REASONING_EFFORT[operation];
  const efficient = /^grok-4\.(3|20)(-|$)/.test(id);
  if (efficient && (effort === "high" || effort === "xhigh")) effort = "medium";
  if (/^grok-(4\.5|build)(-|$)/.test(id) && effort === "xhigh") effort = "high";
  if (effort === "none" && !/^grok-4\.3(-|$)/.test(id)) effort = "low";
  return effort;
}

/* ------------------------------------------------------------------------------------------------
 * One request and its ledger row
 * ---------------------------------------------------------------------------------------------- */

type RequestSpec = {
  operation: Operation;
  model: string;
  prompt: Prompt;
  /** Set when re-asking after an answer that did not match the required structure. */
  correction?: readonly string[];
  format?: { name: string; schema: JsonSchema };
  tool?: XSearchTool;
  maxTurns?: number;
  fingerprint: string | null;
  lens?: string | null;
};

type Sent = {
  callId: string;
  /** The model the provider says it ran, or the one asked for. */
  model: string;
  response: XaiResponse;
  usage: UsageSummary;
  cost: ResolvedCost;
  toolCalls: ToolCallRecord[];
  citations: string[];
  text: string;
  httpStatus: number;
  durationMs: number;
  completedAt: Date;
};

type Verdict = { status: CallStatus; errorCode?: string | null; errorMessage?: string | null };

const REFUSED_KINDS: ReadonlySet<ProviderErrorKind> = new Set(["auth", "billing", "invalid_request", "model_unavailable", "not_configured"]);

function buildRequest(spec: RequestSpec): XaiRequest {
  const model = spec.model.trim();
  const request: XaiRequest = { model, input: toMessages(spec.prompt, spec.correction) };
  if (spec.tool) {
    request.tools = [spec.tool];
    request.tool_choice = "auto";
    request.max_turns = Math.min(MAX_TURNS_LIMIT, Math.max(1, Math.round(spec.maxTurns ?? 2)));
  }
  const effort = effortFor(model, spec.operation);
  if (effort) request.reasoning = { effort };
  if (spec.format) request.text = { format: { type: "json_schema", name: spec.format.name, schema: spec.format.schema } };
  request.temperature = TEMPERATURE;
  request.top_p = TOP_P;
  request.max_output_tokens = MAX_OUTPUT_TOKENS[spec.operation];
  request.prompt_cache_key = `intel:${spec.operation}:v${PROMPT_VERSION}`;
  return request;
}

/** A request that is refused before anything is sent still gets its ledger row and a call id. */
async function refuse(ctx: CallContext, spec: Pick<RequestSpec, "operation" | "model" | "lens">, message: string): Promise<never> {
  const callId = await recordCall(ctx, {
    operation: spec.operation,
    model: spec.model.trim() || "unknown",
    status: "rejected",
    errorCode: "invalid_input",
    errorMessage: message,
    durationMs: 0,
    costUsd: 0,
    costSource: "unknown",
    lens: spec.lens,
  });
  throw new ProviderError("invalid_request", message, { callId });
}

/**
 * Nothing to ask (an empty list of posts, say): no request is made and the empty result is returned.
 * The ledger still gets a zero-cost row marked "not_sent", so the returned call id is a real one.
 */
async function nothingToSend<T>(ctx: CallContext, spec: Pick<RequestSpec, "operation" | "model" | "lens">, data: T): Promise<OpResult<T>> {
  const model = spec.model.trim() || "unknown";
  const callId = await recordCall(ctx, {
    operation: spec.operation,
    model,
    status: "ok",
    errorCode: "not_sent",
    durationMs: 0,
    costUsd: 0,
    costSource: "unknown",
    lens: spec.lens,
  });
  return { data, callId, costUsd: 0, costSource: "unknown", model, durationMs: 0 };
}

/**
 * Send one request. A response that arrives — complete or not — is returned for the caller to judge
 * and record. A request that fails is recorded here and thrown as a ProviderError carrying its call id.
 */
async function send(ctx: CallContext, spec: RequestSpec): Promise<Sent> {
  const requested = spec.model.trim();
  if (requested === "") return refuse(ctx, spec, "No model was named for this request.");

  const callId = newCallId();
  const started = Date.now();
  try {
    const result = await createResponse(buildRequest(spec), { signal: ctx.signal, clientRequestId: callId });
    const completedAt = new Date();
    const { response } = result;
    const usage = extractUsage(response.usage);
    const model = response.model ?? requested;
    return {
      callId,
      model,
      response,
      usage,
      // Price an estimate by the id that was asked for when the provider answers with one the price list does not know.
      cost: resolveCost(priceFor(model) ? model : requested, usage),
      toolCalls: extractToolCalls(response),
      citations: extractCitations(response),
      text: outputText(response),
      httpStatus: result.httpStatus,
      durationMs: completedAt.getTime() - started,
      completedAt,
    };
  } catch (error) {
    const failure = error instanceof XaiError ? error : new XaiError("network", "The request to xAI failed unexpectedly.", { cause: error, attempts: 1 });
    // Never sent: it cost nothing. Sent without a usage report: the cost is not known.
    const cost: ResolvedCost = failure.usage ? resolveCost(requested, failure.usage) : { costUsd: failure.attempts === 0 ? 0 : null, costTicks: null, costSource: "unknown" };
    failure.callId = await recordCall(ctx, {
      id: callId,
      operation: spec.operation,
      model: requested,
      status: REFUSED_KINDS.has(failure.kind) ? "rejected" : "error",
      httpStatus: failure.status,
      errorCode: failure.providerCode ? `${failure.kind}:${failure.providerCode}` : failure.kind,
      errorMessage: failure.message,
      durationMs: Date.now() - started,
      usage: failure.usage,
      costUsd: cost.costUsd,
      costTicks: cost.costTicks,
      costSource: cost.costSource,
      fingerprint: spec.fingerprint,
      responseId: failure.responseId,
      lens: spec.lens,
    });
    throw failure;
  }
}

/** Write the ledger row of a request that produced a response. */
async function settle(ctx: CallContext, spec: RequestSpec, sent: Sent, verdict: Verdict): Promise<void> {
  await recordCall(ctx, {
    id: sent.callId,
    operation: spec.operation,
    model: sent.model,
    status: verdict.status,
    httpStatus: sent.httpStatus,
    errorCode: verdict.errorCode ?? null,
    errorMessage: verdict.errorMessage ?? null,
    durationMs: sent.durationMs,
    usage: sent.usage,
    searchCalls: sent.toolCalls.length > 0 ? sent.toolCalls.length : null,
    toolCalls: sent.toolCalls,
    costUsd: sent.cost.costUsd,
    costTicks: sent.cost.costTicks,
    costSource: sent.cost.costSource,
    fingerprint: spec.fingerprint,
    responseId: sent.response.id || null,
    lens: spec.lens,
  });
}

/** What several requests for one operation cost together, and how well that is known. */
function combinedCost(parts: readonly ResolvedCost[]): { costUsd: number; costSource: CostSource } {
  const known = parts.filter((part) => part.costUsd !== null);
  const total = known.reduce((sum, part) => sum + (part.costUsd ?? 0), 0);
  let costSource: CostSource = "unknown";
  if (known.length > 0) costSource = parts.every((part) => part.costSource === "provider_reported") ? "provider_reported" : "estimated";
  return { costUsd: Math.round(total * 1e8) / 1e8, costSource };
}

/* ------------------------------------------------------------------------------------------------
 * Structured operations (no searching)
 * ---------------------------------------------------------------------------------------------- */

type StructuredSpec<T> = { operation: Operation; model: string; prompt: Prompt; output: OutputDef<T>; lens?: string | null };

type Reading<T> =
  | { ok: true; data: T }
  | { ok: false; kind: ProviderErrorKind; verdict: Verdict; message: string; issues: string[] | null };

function readStructured<T>(sent: Sent, output: OutputDef<T>): Reading<T> {
  const { response } = sent;
  if (response.status !== "completed") {
    const reason = response.incompleteReason ?? response.status;
    if (reason === "content_filter") {
      const message = "The provider's content filter stopped the answer.";
      return { ok: false, kind: "invalid_request", verdict: { status: "rejected", errorCode: "content_filter", errorMessage: message }, message, issues: null };
    }
    const message = `The answer ended early (${reason}).`;
    return { ok: false, kind: "incomplete", verdict: { status: "error", errorCode: `incomplete:${reason}`, errorMessage: message }, message, issues: null };
  }
  if (sent.text.trim() === "" && refusalOf(response) !== null) {
    // The refusal text may repeat what was asked, so it is deliberately kept out of the ledger and the error.
    const message = "The model declined to answer.";
    return { ok: false, kind: "invalid_request", verdict: { status: "rejected", errorCode: "refusal", errorMessage: message }, message, issues: null };
  }

  const parsed = parseJsonOutput(sent.text);
  const result = parsed.ok ? output.parse(stripCitationMarkupDeep(parsed.value)) : { ok: false as const, issues: ["(root): the answer was not one valid JSON object"] };
  if (result.ok) return { ok: true, data: result.data };
  const message = `The answer did not match the required structure: ${result.issues.slice(0, 4).join("; ")}`;
  return { ok: false, kind: "parse", verdict: { status: "error", errorCode: "parse", errorMessage: message }, message, issues: result.issues };
}

/**
 * Ask for a structured answer. An answer that does not match its contract is asked for once more
 * with the problems spelled out; a second miss is a "parse" failure. Each request has its own
 * ledger row; the result reports the cost of both.
 */
async function structured<T>(ctx: CallContext, spec: StructuredSpec<T>): Promise<OpResult<T>> {
  const started = Date.now();
  const print = fingerprint(spec.operation, { system: spec.prompt.system, user: renderUserMessage(spec.prompt) });
  const costs: ResolvedCost[] = [];
  let correction: string[] | undefined;

  for (let attempt = 1; ; attempt++) {
    const request: RequestSpec = { ...spec, correction, format: { name: spec.output.name, schema: spec.output.schema }, fingerprint: print };
    const sent = await send(ctx, request);
    costs.push(sent.cost);

    const reading = readStructured(sent, spec.output);
    if (reading.ok) {
      await settle(ctx, request, sent, { status: "ok" });
      return { data: reading.data, callId: sent.callId, ...combinedCost(costs), model: sent.model, durationMs: Date.now() - started };
    }
    await settle(ctx, request, sent, reading.verdict);
    if (reading.issues === null || attempt >= 2) {
      throw new ProviderError(reading.kind, `${spec.operation}: ${reading.message}`, { status: sent.httpStatus, callId: sent.callId });
    }
    correction = reading.issues;
  }
}

/* ------------------------------------------------------------------------------------------------
 * Search-type operations
 * ---------------------------------------------------------------------------------------------- */

const DATE = /^\d{4}-\d{2}-\d{2}$/;

function isDate(value: string): boolean {
  if (!DATE.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

function utcToday(today: string): string {
  return isDate(today) ? today : new Date().toISOString().slice(0, 10);
}

function handleList(values: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of values) {
    const handle = normalizeHandle(raw);
    if (handle && !out.some((existing) => existing.toLowerCase() === handle.toLowerCase())) out.push(handle);
  }
  return out.slice(0, 20);
}

/**
 * The X search tool. `toDate` is the last day wanted (inclusive); the API's `to_date` is exclusive,
 * so one day is added. The API accepts an allow list or an exclude list, never both.
 * Image and video understanding stay off: they are billed separately and the library stores text.
 */
function searchTool(options: { fromDate?: string; toDate?: string; allow?: readonly string[]; exclude?: readonly string[] }): XSearchTool {
  const tool: XSearchTool = { type: "x_search" };
  if (options.fromDate) tool.from_date = options.fromDate;
  if (options.toDate) tool.to_date = addDays(options.toDate, 1);
  if (options.allow && options.allow.length > 0) tool.allowed_x_handles = [...options.allow];
  else if (options.exclude && options.exclude.length > 0) tool.excluded_x_handles = [...options.exclude];
  tool.enable_image_understanding = false;
  tool.enable_video_understanding = false;
  return tool;
}

function emptyOutcome(reason: SearchOutcome["unusableReason"], at: Date): SearchOutcome {
  return {
    usable: reason === null,
    unusableReason: reason,
    candidates: [],
    citations: [],
    searchCalls: 0,
    postsFetched: null,
    usersFetched: null,
    toolCalls: [],
    leads: { next_queries: [], related_topics: [], creators: [] },
    notes: "",
    observedAt: at,
    profile: null,
  };
}

type TranscribeSpec = {
  operation: Operation;
  model: string;
  prompt: Prompt;
  output: OutputDef<SearchWire>;
  tool: XSearchTool;
  maxTurns: number;
  fingerprint: string;
  lens?: string | null;
  /** Keep only these candidates (used when specific posts were asked for). */
  keep?: (candidate: SearchWire["posts"][number]) => boolean;
};

/**
 * Run one search-type request and decide whether its content may be used.
 *
 * Nothing is taken on trust: a response that did not complete, ran no search, or fetched nothing
 * yields no candidates at all, because whatever "posts" it contains cannot have come from X.
 * There is no second attempt for an unreadable answer — asking again would run (and bill) the
 * searches again; the caller decides whether the angle is worth repeating.
 */
async function transcribe(ctx: CallContext, spec: TranscribeSpec): Promise<OpResult<SearchOutcome>> {
  const request: RequestSpec = { ...spec, format: { name: spec.output.name, schema: spec.output.schema } };
  const sent = await send(ctx, request);
  const { usage } = sent;

  const ranSearch = sent.toolCalls.length > 0 || (usage.searchCalls ?? 0) > 0;
  const fetchReported = usage.postsFetched !== null || usage.usersFetched !== null;
  const fetched = (usage.postsFetched ?? 0) + (usage.usersFetched ?? 0);

  let reason: SearchOutcome["unusableReason"] = null;
  let wire: SearchWire | null = null;
  if (sent.response.status !== "completed") reason = "incomplete";
  else if (!ranSearch) reason = "no_search_call";
  else {
    const parsed = parseJsonOutput(sent.text);
    const read = parsed.ok ? spec.output.parse(parsed.value) : null;
    if (read && read.ok) wire = read.data;
    if (fetchReported && fetched === 0) reason = "nothing_fetched";
    else if (!wire) reason = "unparseable";
  }
  const usable = reason === null;

  const verdicts: Record<NonNullable<SearchOutcome["unusableReason"]>, Verdict> = {
    incomplete: { status: "error", errorCode: `incomplete:${sent.response.incompleteReason ?? sent.response.status}`, errorMessage: "The answer ended early." },
    no_search_call: { status: "error", errorCode: "no_search_call", errorMessage: "The model answered without searching." },
    // A search that honestly found nothing is a valid, paid-for answer — not a failure.
    nothing_fetched: { status: "ok" },
    unparseable: { status: "error", errorCode: "parse", errorMessage: "The answer could not be read as the required structure." },
  };
  await settle(ctx, request, sent, reason === null ? { status: "ok" } : verdicts[reason]);

  let candidates = usable && wire ? wire.posts : [];
  // The usage report says no post was fetched: whatever posts the answer lists did not come from X.
  if (usage.postsFetched === 0) candidates = [];
  if (spec.keep) candidates = candidates.filter(spec.keep);

  const outcome: SearchOutcome = {
    usable,
    unusableReason: reason,
    candidates,
    // Only what the provider itself attached to the answer. Nothing here is read from the model's JSON.
    citations: sent.citations,
    searchCalls: usage.searchCalls ?? sent.toolCalls.length,
    postsFetched: usage.postsFetched,
    usersFetched: usage.usersFetched,
    toolCalls: sent.toolCalls,
    // The searcher's own remarks and suggestions are kept even when a search found nothing:
    // they tell the strategist what was tried. They are never treated as facts about X.
    leads: wire ? wire.leads : { next_queries: [], related_topics: [], creators: [] },
    notes: wire ? wire.notes : "",
    observedAt: sent.completedAt,
    profile: usable && wire ? wire.profile : null,
  };
  return { data: outcome, callId: sent.callId, costUsd: sent.cost.costUsd ?? 0, costSource: sent.cost.costSource, model: sent.model, durationMs: sent.durationMs };
}

function uniqueAliases<T extends { alias: string }>(items: readonly T[]): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const alias = item.alias.trim();
    if (alias === "" || seen.has(alias)) return false;
    seen.add(alias);
    return true;
  });
}

function emptyLens(lens: LensKey): LensDraft {
  switch (lens) {
    case "standouts":
      return { lens, items: [] };
    case "momentum":
      return { lens, themes: [] };
    case "voices":
      return { lens, insights: [] };
    case "debates":
      return { lens, debates: [] };
    case "creators":
      return { lens, creators: [] };
    case "patterns":
      return { lens, patterns: [] };
    case "opportunities":
      return { lens, opportunities: [] };
  }
}

/* ------------------------------------------------------------------------------------------------
 * The provider
 * ---------------------------------------------------------------------------------------------- */

export const grokProvider: ResearchProvider = {
  planResearch(ctx, input) {
    return structured(ctx, { operation: "plan", model: input.model, prompt: planPrompt(input), output: planOutput(input) });
  },

  planRefinement(ctx, input) {
    const output = refinementOutput({ maxAngles: input.maxAngles, takenKeys: input.memory.map((angle) => angle.key) });
    return structured(ctx, { operation: "refine", model: input.model, prompt: refinementPrompt(input), output });
  },

  async searchPosts(ctx, input) {
    const spec = { operation: "search" as const, model: input.model, lens: input.angle.lens };
    if (!isDate(input.fromDate) || !isDate(input.toDate) || input.fromDate > input.toDate) {
      return refuse(ctx, spec, "The search window is not a valid pair of dates (YYYY-MM-DD, from before to).");
    }
    const allow = handleList(input.angle.allow_handles);
    const exclude = allow.length > 0 ? [] : handleList(input.angle.exclude_handles);
    const maxPosts = Math.min(100, Math.max(1, Math.round(input.maxPosts)));
    const language = /^[a-z]{2,3}(-[a-z]{2,4})?$/i.test(input.brief.language) ? input.brief.language.toLowerCase() : "";
    const cleaned = {
      ...input,
      today: utcToday(input.today),
      maxPosts,
      brief: { ...input.brief, language },
      angle: { ...input.angle, allow_handles: allow, exclude_handles: exclude },
    };
    return transcribe(ctx, {
      ...spec,
      prompt: searchPrompt(cleaned),
      output: searchOutput(maxPosts),
      tool: searchTool({ fromDate: input.fromDate, toDate: input.toDate, allow, exclude }),
      maxTurns: input.maxTurns,
      fingerprint: searchFingerprint({
        topic: input.brief.topic.name,
        intent: input.angle.intent,
        queries: input.angle.queries,
        fromDate: input.fromDate,
        toDate: input.toDate,
        allowHandles: allow,
        excludeHandles: exclude,
        language,
      }),
    });
  },

  async fetchTimeline(ctx, input) {
    const spec = { operation: "baseline" as const, model: input.model };
    const handle = normalizeHandle(input.handle);
    if (!handle) return refuse(ctx, spec, "The account handle is not valid.");
    const today = utcToday(input.today);
    const fromDate = addDays(today, -Math.min(365, Math.max(1, Math.round(input.sinceDays))));
    const maxPosts = Math.min(100, Math.max(1, Math.round(input.maxPosts)));
    return transcribe(ctx, {
      ...spec,
      prompt: timelinePrompt({ handle, fromDate, maxPosts, today }),
      output: timelineOutput(maxPosts),
      // The window ends today, so today's posts are included.
      // The tool is deliberately NOT limited to the account: that restriction silently disables user
      // search, which is the only source of the follower count (verified live, docs/validation/README.md).
      // The query names the account instead, and only the account's own posts are kept.
      tool: searchTool({ fromDate, toDate: today }),
      maxTurns: input.maxTurns,
      fingerprint: fingerprint("baseline", { handle: handle.toLowerCase(), from: fromDate, to: today, max: maxPosts }),
      keep: (candidate) => normalizeHandle(candidate.handle)?.toLowerCase() === handle.toLowerCase(),
    });
  },

  async fetchPosts(ctx, input) {
    const spec = { operation: "refresh" as const, model: input.model };
    const wanted = new Map<string, string>();
    for (const post of input.posts) {
      if (isValidPostId(post.id) && !wanted.has(post.id)) wanted.set(post.id, canonicalPostUrl(normalizeHandle(post.handle), post.id));
    }
    if (wanted.size === 0) return nothingToSend(ctx, spec, emptyOutcome("nothing_fetched", new Date()));
    return transcribe(ctx, {
      ...spec,
      prompt: postsPrompt({ urls: [...wanted.values()], today: utcToday(input.today) }),
      output: postsOutput(wanted.size),
      // No dates and no handle filter: a post is fetched by its URL, whenever it was published.
      tool: searchTool({}),
      maxTurns: input.maxTurns,
      fingerprint: fingerprint("refresh", { ids: [...wanted.keys()].sort() }),
      // Thread fetches bring parents and replies along. Only the posts that were asked for are kept.
      keep: (candidate) => {
        const parsed = typeof candidate.url === "string" ? parsePostUrl(candidate.url) : null;
        return parsed !== null && wanted.has(parsed.id);
      },
    });
  },

  async fetchProfile(ctx, input) {
    const spec = { operation: "profile" as const, model: input.model };
    const handle = normalizeHandle(input.handle);
    if (!handle) return refuse(ctx, spec, "The account handle is not valid.");
    return transcribe(ctx, {
      ...spec,
      prompt: profilePrompt({ handle, today: utcToday(input.today) }),
      output: profileOutput(),
      // Not limited to the account, for the same reason as the timeline: user search returns nothing
      // when the tool is restricted to a handle.
      tool: searchTool({}),
      maxTurns: 2,
      fingerprint: fingerprint("profile", { handle: handle.toLowerCase() }),
    });
  },

  async judgeRelevance(ctx, input) {
    const posts = uniqueAliases(input.posts);
    if (posts.length === 0) return nothingToSend(ctx, { operation: "relevance", model: input.model }, { judgements: [] });
    return structured(ctx, {
      operation: "relevance",
      model: input.model,
      prompt: relevancePrompt({ ...input, posts }),
      output: relevanceOutput(posts.map((post) => post.alias)),
    });
  },

  async analysePosts(ctx, input) {
    const posts = uniqueAliases(input.posts);
    if (posts.length === 0) return nothingToSend(ctx, { operation: "analysis", model: input.model }, { analyses: [] });
    return structured(ctx, {
      operation: "analysis",
      model: input.model,
      prompt: analysisPrompt({ ...input, posts }),
      output: analysisOutput(posts.map((post) => post.alias)),
    });
  },

  writeReport(ctx, input) {
    const evidence = uniqueAliases(input.evidence);
    return structured(ctx, {
      operation: "synthesis",
      model: input.model,
      prompt: reportPrompt({ ...input, evidence }),
      output: reportOutput({ mode: input.brief.mode, evidence }),
    });
  },

  routeMessage(ctx, input) {
    return structured(ctx, { operation: "route", model: input.model, prompt: routePrompt(input), output: routeOutput({ message: input.message }) });
  },

  answerFollowUp(ctx, input) {
    const evidence = uniqueAliases(input.evidence);
    return structured(ctx, {
      operation: "answer",
      model: input.model,
      prompt: answerPrompt({ ...input, evidence }),
      output: answerOutput(evidence.map((item) => item.alias)),
    });
  },

  writeContent(ctx, input) {
    const evidence = uniqueAliases(input.evidence);
    const count = Math.min(31, Math.max(1, Math.round(input.count)));
    return structured(ctx, {
      operation: "content",
      model: input.model,
      prompt: contentPrompt({ ...input, evidence, count }),
      output: contentOutput({ aliases: evidence.map((item) => item.alias), count }),
    });
  },

  resolveTopics(ctx, input) {
    const max = Math.min(12, Math.max(1, Math.round(input.max)));
    return structured(ctx, { operation: "topics", model: input.model, prompt: topicsPrompt({ ...input, max }), output: topicsOutput(max) });
  },

  async analyseLens(ctx, input) {
    const spec = { operation: "lens" as const, model: input.model, lens: input.lens };
    const evidence = uniqueAliases(input.evidence);
    if (evidence.length === 0) return nothingToSend(ctx, spec, emptyLens(input.lens));
    const max = Math.min(12, Math.max(1, Math.round(input.max)));
    return structured(ctx, { ...spec, prompt: lensPrompt({ ...input, evidence, max }), output: lensOutput({ lens: input.lens, evidence, max }) });
  },

  async writeBrief(ctx, input) {
    const findings = uniqueAliases(input.findings);
    if (findings.length === 0) return refuse(ctx, { operation: "brief", model: input.model }, "A briefing needs at least one finding.");
    return structured(ctx, {
      operation: "brief",
      model: input.model,
      prompt: briefPrompt({ ...input, findings }),
      output: briefOutput(findings.map((finding) => finding.alias)),
    });
  },

  async gradeCreator(ctx, input) {
    const handle = normalizeHandle(input.handle);
    if (!handle) return refuse(ctx, { operation: "grade", model: input.model }, "The account handle is not valid.");
    const evidence = uniqueAliases(input.evidence);
    return structured(ctx, {
      operation: "grade",
      model: input.model,
      prompt: gradePrompt({ ...input, handle, evidence }),
      output: gradeOutput(evidence.map((item) => item.alias)),
    });
  },
};

/**
 * The cheapest request that proves the key, the model and the connection work together:
 * no search tool, no structured output, a one-word answer.
 */
export async function grokProbe(ctx: CallContext, model: string): Promise<OpResult<{ reply: string }>> {
  const request: RequestSpec = { operation: "probe", model, prompt: probePrompt(), fingerprint: null };
  const sent = await send(ctx, request);
  // An answer cut off at the tiny output limit still proves everything the probe is for.
  const cutAtLimit = sent.response.status === "incomplete" && sent.response.incompleteReason === "max_output_tokens";
  if (sent.response.status !== "completed" && !cutAtLimit) {
    const message = `The answer ended early (${sent.response.incompleteReason ?? sent.response.status}).`;
    await settle(ctx, request, sent, { status: "error", errorCode: "incomplete", errorMessage: message });
    throw new ProviderError("incomplete", `probe: ${message}`, { status: sent.httpStatus, callId: sent.callId });
  }
  await settle(ctx, request, sent, { status: "ok" });
  return {
    data: { reply: sent.text.trim().slice(0, 200) },
    callId: sent.callId,
    costUsd: sent.cost.costUsd ?? 0,
    costSource: sent.cost.costSource,
    model: sent.model,
    durationMs: sent.durationMs,
  };
}
