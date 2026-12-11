/**
 * The OpenAPI 3.1 description of the REST API, generated from the same zod schemas the handlers
 * parse requests with and type their responses against (./schemas.ts, ./spec.ts).
 *
 * Pure: no I/O. The document is built once per process and served by GET /api/v1/openapi.json.
 */
import { z } from "zod";
import { CreatorReportSchema } from "@/lib/creators/types";
import { FindingBodySchema } from "@/lib/feed/types";
import { AnswerDataSchema, DraftContentSchema, EvidenceItemSchema, ProgressStepSchema, ReportSchema, RunQualitySchema, RunStatsSchema } from "@/lib/research/types";
import {
  AccountSchema,
  AllowanceSchema,
  CreatorReportAcceptedSchema,
  CreatorReportStatusSchema,
  DeletedSchema,
  DraftAcceptedSchema,
  DraftListSchema,
  DraftSchema,
  ErrorSchema,
  FindingListSchema,
  FindingSchema,
  LibraryPostDetailSchema,
  LibraryPostListSchema,
  LibraryPostSchema,
  MessageAcceptedSchema,
  MessageSchema,
  ObservationSchema,
  PublicCreatorSchema,
  RateLimitStateSchema,
  ResearchStartedSchema,
  RunSchema,
  SavedDraftSchema,
  SavedFindingSchema,
  SavedItemSchema,
  SavedListSchema,
  SavedPostSchema,
  SavedResearchSchema,
  SessionListSchema,
  SessionSchema,
  SessionSummarySchema,
  TopicFollowedSchema,
  TopicListSchema,
  TopicQueuedSchema,
  TopicSchema,
} from "./schemas";
import { OPERATIONS, type Operation } from "./spec";

export const API_BASE_PATH = "/api/v1";
export const API_VERSION = "1.0.0";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

/** Named schemas, in the order they appear under components.schemas. */
const COMPONENTS: readonly (readonly [string, z.ZodType])[] = [
  ["Error", ErrorSchema],
  ["Account", AccountSchema],
  ["Allowance", AllowanceSchema],
  ["RateLimitState", RateLimitStateSchema],
  ["Topic", TopicSchema],
  ["TopicList", TopicListSchema],
  ["TopicFollowed", TopicFollowedSchema],
  ["TopicQueued", TopicQueuedSchema],
  ["Deleted", DeletedSchema],
  ["Finding", FindingSchema],
  ["FindingBody", FindingBodySchema],
  ["FindingList", FindingListSchema],
  ["EvidenceItem", EvidenceItemSchema],
  ["LibraryPost", LibraryPostSchema],
  ["LibraryPostList", LibraryPostListSchema],
  ["LibraryPostDetail", LibraryPostDetailSchema],
  ["Observation", ObservationSchema],
  ["ResearchStarted", ResearchStartedSchema],
  ["MessageAccepted", MessageAcceptedSchema],
  ["Run", RunSchema],
  ["Report", ReportSchema],
  ["ProgressStep", ProgressStepSchema],
  ["RunStats", RunStatsSchema],
  ["RunQuality", RunQualitySchema],
  ["SessionSummary", SessionSummarySchema],
  ["SessionList", SessionListSchema],
  ["Session", SessionSchema],
  ["Message", MessageSchema],
  ["AnswerData", AnswerDataSchema],
  ["Draft", DraftSchema],
  ["DraftContent", DraftContentSchema],
  ["DraftList", DraftListSchema],
  ["DraftAccepted", DraftAcceptedSchema],
  ["CreatorReportAccepted", CreatorReportAcceptedSchema],
  ["CreatorReportStatus", CreatorReportStatusSchema],
  ["CreatorReport", CreatorReportSchema],
  ["PublicCreator", PublicCreatorSchema],
  ["SavedItem", SavedItemSchema],
  ["SavedList", SavedListSchema],
  ["SavedPost", SavedPostSchema],
  ["SavedFinding", SavedFindingSchema],
  ["SavedResearch", SavedResearchSchema],
  ["SavedDraft", SavedDraftSchema],
];

const SCHEMA_REF = (id: string) => `#/components/schemas/${id}`;
const SAFE_INTEGER = 9_007_199_254_740_991;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Tidy one generated JSON Schema for OpenAPI:
 * - no `$schema` / `$id` (the document declares the dialect once);
 * - integer bounds that only restate JavaScript's safe-integer range are dropped;
 * - in responses, `additionalProperties: false` is dropped so fields can be added later without
 *   breaking clients (request bodies never carry it: unknown fields are ignored).
 */
function tidy(value: Json, opts: { response: boolean }): Json {
  if (Array.isArray(value)) return value.map((item) => tidy(item, opts));
  if (!isObject(value)) return value;
  const out: JsonObject = {};
  for (const [key, child] of Object.entries(value)) {
    if (key === "$schema" || key === "$id") continue;
    if (opts.response && key === "additionalProperties" && child === false) continue;
    if ((key === "minimum" && child === -SAFE_INTEGER) || (key === "maximum" && child === SAFE_INTEGER)) continue;
    out[key] = tidy(child, opts);
  }
  return out;
}

function asJson(value: unknown): Json {
  return JSON.parse(JSON.stringify(value)) as Json;
}

/** components.schemas: every named response schema, with references between them. */
function componentSchemas(): JsonObject {
  const registry = z.registry<{ id: string }>();
  for (const [id, schema] of COMPONENTS) registry.add(schema, { id });
  const generated = asJson(z.toJSONSchema(registry, { target: "draft-2020-12", uri: SCHEMA_REF, unrepresentable: "any", io: "output" }));
  const schemas = isObject(generated) && isObject(generated.schemas) ? generated.schemas : {};
  const out: JsonObject = {};
  for (const [id] of COMPONENTS) {
    const schema = schemas[id];
    if (schema === undefined) throw new Error(`OpenAPI: schema ${id} was not generated`);
    out[id] = tidy(schema, { response: true });
  }
  return out;
}

/** A request schema (query or body), inline, as the caller sends it. */
function requestSchema(schema: z.ZodType): JsonObject {
  const generated = tidy(asJson(z.toJSONSchema(schema, { target: "draft-2020-12", unrepresentable: "any", io: "input" })), { response: false });
  return isObject(generated) ? generated : {};
}

function componentId(schema: z.ZodType): string {
  const found = COMPONENTS.find(([, candidate]) => candidate === schema);
  if (!found) throw new Error("OpenAPI: a response schema has no component name");
  return found[0];
}

const RATE_LIMIT_HEADERS: JsonObject = {
  "X-RateLimit-Limit": { $ref: "#/components/headers/X-RateLimit-Limit" },
  "X-RateLimit-Remaining": { $ref: "#/components/headers/X-RateLimit-Remaining" },
  "X-RateLimit-Reset": { $ref: "#/components/headers/X-RateLimit-Reset" },
};

const ERROR_RESPONSES: Record<number, { name: string; description: string }> = {
  400: { name: "BadRequest", description: "The request could not be read: invalid JSON, a query parameter or a page cursor that is not valid (code invalid_request)." },
  401: { name: "Unauthorized", description: "The API key is missing, unknown, revoked or expired (code unauthorized)." },
  403: { name: "Forbidden", description: "The key does not have the permission this needs, or the account's email address is not confirmed yet (code forbidden)." },
  404: { name: "NotFound", description: "It does not exist, or it belongs to another account (code not_found)." },
  409: { name: "Conflict", description: "It is still being worked on; try again when it is finished (code conflict)." },
  422: { name: "Unprocessable", description: "The request was read, but a value is not acceptable (code unprocessable)." },
  429: {
    name: "TooManyRequests",
    description: "Too many requests (code rate_limited), or today's allowance is used up (code allowance_reached). Retry-After says how many seconds to wait.",
  },
  500: { name: "InternalError", description: "Something went wrong on our side (code internal_error)." },
  503: { name: "Unavailable", description: "Paused or out of service for now (code unavailable). Try again later." },
};

/** Statuses every authenticated operation can answer. */
const COMMON_ERRORS = [401, 403, 429, 500, 503] as const;

function errorResponse(status: number): JsonObject {
  const spec = ERROR_RESPONSES[status];
  const headers: JsonObject = status === 429 ? { "Retry-After": { $ref: "#/components/headers/Retry-After" }, ...RATE_LIMIT_HEADERS } : status === 503 ? { "Retry-After": { $ref: "#/components/headers/Retry-After" } } : {};
  return {
    description: spec.description,
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
    content: { "application/json": { schema: { $ref: SCHEMA_REF("Error") } } },
  };
}

function parameters(operation: Operation): Json[] {
  const out: Json[] = [];
  for (const param of operation.params ?? []) {
    out.push({ name: param.name, in: "path", required: true, description: param.description, schema: { type: "string" } });
  }
  const query = requestSchema(operation.query);
  const properties = isObject(query.properties) ? query.properties : {};
  const required = Array.isArray(query.required) ? query.required : [];
  for (const [name, schema] of Object.entries(properties)) {
    const described = isObject(schema) ? schema : {};
    const { description, ...rest } = described;
    out.push({
      name,
      in: "query",
      required: required.includes(name),
      ...(typeof description === "string" ? { description } : {}),
      schema: rest,
    });
  }
  return out;
}

function operationObject(operation: Operation): JsonObject {
  const responses: JsonObject = {};
  for (const [status, response] of Object.entries(operation.responses)) {
    if (!response) continue;
    responses[status] = {
      description: response.description,
      headers: RATE_LIMIT_HEADERS,
      content: { "application/json": { schema: { $ref: SCHEMA_REF(componentId(response.schema)) } } },
    };
  }
  const statuses = [...new Set<number>([...operation.errors, ...COMMON_ERRORS])].sort((a, b) => a - b);
  for (const status of statuses) responses[String(status)] = { $ref: `#/components/responses/${ERROR_RESPONSES[status].name}` };

  const params = parameters(operation);
  return {
    operationId: operation.id,
    tags: [operation.tag],
    summary: operation.summary,
    ...(operation.description ? { description: operation.description } : {}),
    security: [{ bearerAuth: [operation.scope] }],
    "x-required-scope": operation.scope,
    ...(params.length > 0 ? { parameters: params } : {}),
    ...(operation.body
      ? { requestBody: { required: true, content: { "application/json": { schema: requestSchema(operation.body) } } } }
      : {}),
    responses,
  };
}

const DESCRIPTION = [
  "Read the intelligence your account sees in the app, start research, ask for creator reports, save items and generate content.",
  "",
  "**Authentication.** Send an API key from the app's settings as `Authorization: Bearer <key>`. Each key has permissions: `read`, `research` (starts work that uses your daily allowances) and `write` (changes topics and saved items). Each operation names the permission it needs.",
  "",
  "**Conventions.** JSON in and out, snake_case fields, ISO 8601 timestamps in UTC. A number we do not know is `null`, never 0. Lists answer `{ \"data\": [...], \"next_cursor\": string | null }`: pass `next_cursor` as `cursor` for the next page. Something that belongs to another account answers 404, exactly like something that does not exist.",
  "",
  "**Long work.** Starting research, a creator report or a draft answers `202` with an id to poll.",
  "",
  "**Errors.** `{ \"error\": { \"code\", \"message\" } }` with the matching status: 400 invalid_request, 401 unauthorized, 403 forbidden, 404 not_found, 405 method_not_allowed, 409 conflict, 422 unprocessable, 429 rate_limited or allowance_reached (with `Retry-After`), 500 internal_error, 503 unavailable.",
  "",
  "**Rate limits.** Requests are counted per account, whichever key is used. Answers to requests made with a working key carry `X-RateLimit-Limit`, `X-RateLimit-Remaining` and `X-RateLimit-Reset` (Unix time, in seconds).",
].join("\n");

const TAGS = ["Account", "Topics", "Findings", "Posts", "Research", "Creators", "Saved", "Drafts", "Meta"];

/** Build the document (not cached: see `openApiDocument`). */
export function buildOpenApiDocument(): JsonObject {
  const paths: JsonObject = {};
  for (const operation of OPERATIONS) {
    const item = isObject(paths[operation.path]) ? (paths[operation.path] as JsonObject) : {};
    item[operation.method.toLowerCase()] = operationObject(operation);
    paths[operation.path] = item;
  }
  paths["/openapi.json"] = {
    get: {
      operationId: "getOpenApi",
      tags: ["Meta"],
      summary: "This description of the API",
      security: [],
      responses: { "200": { description: "The OpenAPI 3.1 document.", content: { "application/json": { schema: { type: "object" } } } } },
    },
  };

  const responses: JsonObject = {};
  for (const status of Object.keys(ERROR_RESPONSES)) responses[ERROR_RESPONSES[Number(status)].name] = errorResponse(Number(status));

  return {
    openapi: "3.1.0",
    jsonSchemaDialect: "https://spec.openapis.org/oas/3.1/dialect/base",
    info: { title: "Legiit Intelligence API", version: API_VERSION, description: DESCRIPTION },
    servers: [{ url: API_BASE_PATH }],
    security: [{ bearerAuth: [] }],
    tags: TAGS.map((name) => ({ name })),
    paths,
    components: {
      securitySchemes: {
        bearerAuth: { type: "http", scheme: "bearer", description: "An API key created in the app (it starts with li_)." },
      },
      headers: {
        "Retry-After": { description: "Seconds to wait before trying again.", schema: { type: "integer", minimum: 1 } },
        "X-RateLimit-Limit": { description: "Requests allowed per minute for the account.", schema: { type: "integer" } },
        "X-RateLimit-Remaining": { description: "Requests left in the current minute.", schema: { type: "integer" } },
        "X-RateLimit-Reset": { description: "When the current minute's window ends (Unix time, in seconds).", schema: { type: "integer" } },
      },
      responses,
      schemas: componentSchemas(),
    },
  };
}

let cached: JsonObject | null = null;

/** The document, built once per process. */
export function openApiDocument(): JsonObject {
  cached ??= buildOpenApiDocument();
  return cached;
}
