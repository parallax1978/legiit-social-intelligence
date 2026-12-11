import "server-only";
import { after } from "next/server";
import type { z } from "zod";
import type { Actor } from "@/lib/auth/actor";
import { actorFromApiKey, apiRateLimit } from "@/lib/auth/api-keys";
import { isApiError } from "@/lib/auth/errors";
import { AppError, RetryableError, describeError } from "@/lib/errors";
import { logEvent } from "@/lib/events";
import { requestWorkerRun } from "@/lib/jobs";
import { clientIp } from "@/lib/limits";
import { isResearchError } from "@/lib/research/errors";
import { DbError } from "@/lib/supabase/service";
import { API_ERROR_CODES, type ApiErrorCodeName, type ErrorBody } from "./schemas";
import type { HttpMethod, Operation, ReplyOf, Responses } from "./spec";

/**
 * The plumbing every /api/v1 endpoint shares:
 *  - API-key authentication with the operation's permission (`actorFromApiKey`);
 *  - the query string and the JSON body parsed with the operation's zod schemas;
 *  - every answer is JSON, never cached, never a redirect; errors are `{ error: { code, message } }`
 *    with the documented status (docs/INTERFACES.md, section 2);
 *  - X-RateLimit-* on every answer to a request made with a working key, Retry-After on 429s;
 *  - the background runner is woken after the answer when the request queued work.
 *
 * Nothing here decides who may read what: every data function called by an endpoint filters by
 * the key's account itself, and something that belongs to another account answers 404 exactly like
 * something that does not exist.
 */

/** What Next passes as the second argument of a route handler. */
export type RouteContext = { params: Promise<Record<string, string | string[] | undefined>> };
export type RouteHandler = (request: Request, context: RouteContext) => Promise<Response>;

/** A successful answer. */
export type Reply = { status: 200 | 201 | 202; body: unknown };

/** Where a request came from, for the record kept on research, saves and creator reports. */
export type ClientKind = "extension" | "api";

export type Call<Q, B> = {
  request: Request;
  actor: Actor;
  params: Record<string, string>;
  query: Q;
  body: B;
  /** The time of the request (taken once, at the start). */
  now: Date;
  client: ClientKind;
  /** The visitor's address as the platform reports it ("unknown" off the platform). */
  ip: string;
  /** Ask for the background runner to be woken once the answer has been sent (after queueing work). */
  wake: () => void;
};

type BodyOf<B> = B extends z.ZodType ? z.output<B> : undefined;

/** Largest JSON body accepted, in bytes. */
export const MAX_BODY_BYTES = 64 * 1024;

/** Requests from the browser extension say so: `X-Legiit-Client: extension/<version>`. */
const EXTENSION_CLIENT = /^extension\/[0-9A-Za-z._+-]{1,32}$/;

export function clientKind(headers: Headers): ClientKind {
  const value = headers.get("x-legiit-client");
  return value !== null && EXTENSION_CLIENT.test(value.trim()) ? "extension" : "api";
}

/* ------------------------------------------------------------------------------------------------
 * Errors
 * ---------------------------------------------------------------------------------------------- */

/** An error answer: status, documented code, a message safe to show, and when to try again. */
export type Failure = {
  status: number;
  code: ApiErrorCodeName;
  message: string;
  retryAfterSeconds: number | null;
};

const MESSAGES = {
  internal: "Something went wrong on our side. Please try again in a moment.",
  busy: "We're busy right now. Please try again in a moment.",
  notFound: "Nothing was found at this address. See /api/v1/openapi.json for the operations of this API.",
} as const;

const CODE_BY_STATUS: Record<number, ApiErrorCodeName> = {
  400: "invalid_request",
  401: "unauthorized",
  403: "forbidden",
  404: "not_found",
  405: "method_not_allowed",
  409: "conflict",
  422: "unprocessable",
  429: "rate_limited",
  500: "internal_error",
  503: "unavailable",
};

function isCode(value: string): value is ApiErrorCodeName {
  return (API_ERROR_CODES as readonly string[]).includes(value);
}

/** Seconds until the next midnight UTC, when daily allowances start again (at least 1). */
export function secondsUntilUtcMidnight(now: Date): number {
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.max(1, Math.ceil((next - now.getTime()) / 1000));
}

/** How long to wait after "too many running at once" (an investigation's first steps take about this long). */
const BUSY_RETRY_SECONDS = 60;
/** How long to wait after a passing database or service problem. */
const TRANSIENT_RETRY_SECONDS = 30;

/**
 * The answer for an error thrown while serving a request.
 * `hasBody`: the request carried a JSON body, so a value the data layer refuses is "unprocessable"
 * (422); on a read it can only come from the query string (400).
 * Returns null for errors that are not ours to describe (they answer 500 and are logged).
 */
export function describeFailure(err: unknown, ctx: { hasBody: boolean; now: Date }): Failure | null {
  if (isApiError(err)) {
    const code = isCode(err.code) ? err.code : (CODE_BY_STATUS[err.status] ?? "internal_error");
    return { status: err.status, code, message: err.message, retryAfterSeconds: err.retryAfterSeconds ?? null };
  }
  if (isResearchError(err)) {
    switch (err.code) {
      case "invalid_input":
        return ctx.hasBody
          ? { status: 422, code: "unprocessable", message: err.message, retryAfterSeconds: null }
          : { status: 400, code: "invalid_request", message: err.message, retryAfterSeconds: null };
      case "not_verified":
        return { status: 403, code: "forbidden", message: err.message, retryAfterSeconds: null };
      case "paused":
      case "unavailable":
        // Not retried automatically: the pause or the outage has no known end.
        return { status: 503, code: "unavailable", message: err.message, retryAfterSeconds: null };
      case "allowance_reached":
        return { status: 429, code: "allowance_reached", message: err.message, retryAfterSeconds: secondsUntilUtcMidnight(ctx.now) };
      case "too_many_running":
        return { status: 429, code: "rate_limited", message: err.message, retryAfterSeconds: BUSY_RETRY_SECONDS };
      case "not_found":
        return { status: 404, code: "not_found", message: err.message, retryAfterSeconds: null };
      case "not_ready":
        return { status: 409, code: "conflict", message: err.message, retryAfterSeconds: null };
    }
  }
  if (err instanceof DbError || err instanceof RetryableError) {
    const delay = err instanceof RetryableError && err.delaySeconds ? err.delaySeconds : TRANSIENT_RETRY_SECONDS;
    return { status: 503, code: "unavailable", message: MESSAGES.busy, retryAfterSeconds: Math.max(1, Math.ceil(delay)) };
  }
  return null;
}

const INTERNAL: Failure = { status: 500, code: "internal_error", message: MESSAGES.internal, retryAfterSeconds: null };

/* ------------------------------------------------------------------------------------------------
 * Answers
 * ---------------------------------------------------------------------------------------------- */

function baseHeaders(): Headers {
  return new Headers({ "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
}

function rateLimitHeaders(headers: Headers, actor: Actor): void {
  const state = apiRateLimit(actor);
  if (!state) return;
  headers.set("X-RateLimit-Limit", String(state.limit));
  headers.set("X-RateLimit-Remaining", String(Math.max(0, state.remaining)));
  headers.set("X-RateLimit-Reset", String(Math.ceil(state.resetAt.getTime() / 1000)));
}

/** The documented error body. */
export function errorBody(failure: Pick<Failure, "code" | "message">): ErrorBody {
  return { error: { code: failure.code, message: failure.message } };
}

export function failureResponse(failure: Failure, headers: Headers = baseHeaders(), now?: Date): Response {
  if (failure.retryAfterSeconds !== null) {
    headers.set("Retry-After", String(failure.retryAfterSeconds));
    if (failure.status === 429 && !headers.has("X-RateLimit-Remaining") && failure.code === "rate_limited" && now) {
      // Refused by the per-minute limit before the key's own counter could be read.
      headers.set("X-RateLimit-Remaining", "0");
      headers.set("X-RateLimit-Reset", String(Math.ceil(now.getTime() / 1000) + failure.retryAfterSeconds));
    }
  }
  return Response.json(errorBody(failure), { status: failure.status, headers });
}

/** Turn whatever was thrown into an answer; anything unexpected is logged without private text. */
async function answerError(err: unknown, ctx: { operation: string; hasBody: boolean; now: Date; headers: Headers }): Promise<Response> {
  const failure = describeFailure(err, ctx);
  if (failure === null) {
    await logEvent("error", "api", "An API request failed", { operation: ctx.operation, error: describeError(err), code: err instanceof AppError ? err.code : null }, "api_request_failed");
    return failureResponse(INTERNAL, ctx.headers);
  }
  if (failure.status === 503 && !(isResearchError(err) || isApiError(err))) {
    await logEvent("warn", "api", "An API request could not be served for now", { operation: ctx.operation, error: describeError(err) }, "api_request_unavailable");
  }
  return failureResponse(failure, ctx.headers, ctx.now);
}

/* ------------------------------------------------------------------------------------------------
 * Reading requests
 * ---------------------------------------------------------------------------------------------- */

/** One short sentence about what is wrong with a value. */
export function describeIssues(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return "The request is not valid.";
  const path = issue.path.map(String).join(".");
  const field = issue.path.length > 0 ? String(issue.path[0]) : "";
  if (path === "" || issue.message.includes(`“${field}”`)) return issue.message;
  return `“${path}”: ${issue.message}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type Parsed<T> = { ok: true; value: T } | { ok: false; failure: Failure };

function invalid(message: string): { ok: false; failure: Failure } {
  return { ok: false, failure: { status: 400, code: "invalid_request", message, retryAfterSeconds: null } };
}

/** The query string through the operation's schema. Empty values count as absent; the first of repeated names wins. */
export function parseQuery<Q extends z.ZodType>(url: URL, schema: Q): Parsed<z.output<Q>> {
  const raw: Record<string, string> = {};
  for (const [name, value] of url.searchParams) {
    if (value === "" || name in raw) continue;
    raw[name] = value;
  }
  const result = schema.safeParse(raw);
  if (!result.success) return invalid(describeIssues(result.error));
  return { ok: true, value: result.data };
}

/** The JSON body through the operation's schema: unreadable → 400, unacceptable values → 422. */
export async function parseBody<B extends z.ZodType>(request: Request, schema: B): Promise<Parsed<z.output<B>>> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return invalid("The request body is too large.");
  let text: string;
  try {
    text = await request.text();
  } catch {
    return invalid("The request body could not be read.");
  }
  if (text.length > MAX_BODY_BYTES) return invalid("The request body is too large.");
  if (text.trim() === "") return invalid("Send a JSON object in the request body, with “Content-Type: application/json”.");
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return invalid("The request body is not valid JSON.");
  }
  if (!isPlainObject(json)) return invalid("The request body must be a JSON object.");
  const result = schema.safeParse(json);
  if (!result.success) return { ok: false, failure: { status: 422, code: "unprocessable", message: describeIssues(result.error), retryAfterSeconds: null } };
  return { ok: true, value: result.data };
}

async function readParams(context: RouteContext | undefined): Promise<Record<string, string>> {
  const raw = context ? await context.params : {};
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(raw ?? {})) {
    if (typeof value === "string") out[name] = value;
    else if (Array.isArray(value)) out[name] = value.join("/");
  }
  return out;
}

/** Wake the background runner after the answer has gone out; outside a request (tests) it is asked directly. */
function scheduleWake(): void {
  try {
    after(() => requestWorkerRun());
  } catch {
    void requestWorkerRun();
  }
}

/* ------------------------------------------------------------------------------------------------
 * Endpoints
 * ---------------------------------------------------------------------------------------------- */

/**
 * A route handler for one documented operation. `run` receives the authenticated account, the
 * parsed query and body, and returns the success answer; anything it throws becomes the documented
 * error answer.
 */
export function endpoint<Q extends z.ZodType, B extends z.ZodType | null, R extends Responses>(
  operation: Operation<Q, B, R>,
  run: (call: Call<z.output<Q>, BodyOf<B>>) => Promise<Extract<ReplyOf<R>, Reply>>,
): RouteHandler {
  return async (request, context) => {
    const now = new Date();
    const headers = baseHeaders();
    const hasBody = operation.body !== null;

    let actor: Actor;
    try {
      actor = await actorFromApiKey(request, operation.scope);
    } catch (err) {
      return answerError(err, { operation: operation.id, hasBody, now, headers });
    }
    rateLimitHeaders(headers, actor);

    try {
      const query = parseQuery(new URL(request.url), operation.query);
      if (!query.ok) return failureResponse(query.failure, headers);
      let body: unknown = undefined;
      if (operation.body !== null) {
        const parsed = await parseBody(request, operation.body);
        if (!parsed.ok) return failureResponse(parsed.failure, headers);
        body = parsed.value;
      }
      let wake = false;
      const reply: Reply = await run({
        request,
        actor,
        params: await readParams(context),
        query: query.value,
        body: body as BodyOf<B>,
        now,
        client: clientKind(request.headers),
        ip: clientIp(request.headers),
        wake: () => {
          wake = true;
        },
      });
      const response = Response.json(reply.body, { status: reply.status, headers });
      if (wake) scheduleWake();
      return response;
    } catch (err) {
      return answerError(err, { operation: operation.id, hasBody, now, headers });
    }
  };
}

const ALL_METHODS: readonly HttpMethod[] = ["GET", "POST", "DELETE"];
const OTHER_METHODS = ["PUT", "PATCH"] as const;

/** The answer to a method the path does not support: 405 with the methods it does, as JSON. */
export function methodNotAllowed(allowed: readonly HttpMethod[]): RouteHandler {
  const allow = [...allowed, ...(allowed.includes("GET") ? ["HEAD"] : []), "OPTIONS"].join(", ");
  return async (request) => {
    // Reading a header keeps this answer per request (it is never prerendered at build time).
    request.headers.get("accept");
    const headers = baseHeaders();
    headers.set("Allow", allow);
    return failureResponse(
      { status: 405, code: "method_not_allowed", message: `${request.method} is not supported here. Use ${allowed.join(" or ")}.`, retryAfterSeconds: null },
      headers,
    );
  };
}

/** Every method the path does not support, for a route file to export: `export const { PUT, PATCH } = unsupported(["GET"])`. */
export function unsupported(allowed: readonly HttpMethod[]): Record<(typeof OTHER_METHODS)[number] | HttpMethod, RouteHandler> {
  const handler = methodNotAllowed(allowed);
  const out = {} as Record<(typeof OTHER_METHODS)[number] | HttpMethod, RouteHandler>;
  for (const method of [...ALL_METHODS, ...OTHER_METHODS]) out[method] = handler;
  return out;
}

/** The answer for any address under /api/v1 that is not an operation: 404 as JSON, never the app's page. */
export const notFoundRoute: RouteHandler = async (request) => {
  // Reading a header keeps this answer per request (it is never prerendered at build time).
  request.headers.get("accept");
  return failureResponse({ status: 404, code: "not_found", message: MESSAGES.notFound, retryAfterSeconds: null });
};
