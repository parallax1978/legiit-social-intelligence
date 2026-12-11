import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { API_BASE_PATH, buildOpenApiDocument, openApiDocument } from "@/lib/api/openapi";
import { API_ERROR_CODES } from "@/lib/api/schemas";
import { OPERATIONS, OPS } from "@/lib/api/spec";

/**
 * The OpenAPI document of /api/v1: generated from the same zod schemas the endpoints parse with,
 * it must describe exactly the operations of docs/INTERFACES.md section 2, each with the key
 * permission it needs, and every route file must serve what the document promises.
 */

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function obj(value: unknown, what: string): JsonObject {
  if (!isObject(value)) throw new Error(`${what} is not an object`);
  return value;
}

const doc = buildOpenApiDocument();
const paths = obj(doc.paths, "paths");
const components = obj(doc.components, "components");
const schemas = obj(components.schemas, "components.schemas");

/** docs/INTERFACES.md section 2: path, method, permission (null: no key). */
const INTERFACE_TABLE: [string, "get" | "post" | "delete", "read" | "write" | "research" | null][] = [
  ["/me", "get", "read"],
  ["/topics", "get", "read"],
  ["/topics", "post", "write"],
  ["/topics/{id}", "delete", "write"],
  ["/feed", "get", "read"],
  ["/findings/{id}", "get", "read"],
  ["/posts", "get", "read"],
  ["/posts/{id}", "get", "read"],
  ["/research", "post", "research"],
  ["/research", "get", "read"],
  ["/research/{session_id}", "get", "read"],
  ["/research/runs/{run_id}", "get", "read"],
  ["/research/{session_id}/messages", "post", "research"],
  ["/research/{session_id}", "delete", "write"],
  ["/investigate", "post", "research"],
  ["/creators/reports", "post", "research"],
  ["/creators/reports/{id}", "get", "read"],
  ["/creators/{handle}", "get", "read"],
  ["/saved", "get", "read"],
  ["/saved", "post", "write"],
  ["/saved/{id}", "delete", "write"],
  ["/drafts", "post", "research"],
  ["/drafts", "get", "read"],
  ["/drafts/{id}", "get", "read"],
  ["/openapi.json", "get", null],
];

function operationAt(path: string, method: string): JsonObject {
  return obj(obj(paths[path], `path ${path}`)[method], `${method.toUpperCase()} ${path}`);
}

/** Every value under `node`, with the JSON path that leads to it. */
function walk(node: Json, visit: (value: Json, path: string) => void, path = "$"): void {
  visit(node, path);
  if (Array.isArray(node)) node.forEach((child, i) => walk(child, visit, `${path}[${i}]`));
  else if (isObject(node)) for (const [key, child] of Object.entries(node)) walk(child, visit, `${path}.${key}`);
}

function resolvePointer(ref: string): Json | undefined {
  if (!ref.startsWith("#/")) return undefined;
  let node: Json | undefined = doc;
  for (const raw of ref.slice(2).split("/")) {
    const part = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (!isObject(node)) return undefined;
    node = node[part];
  }
  return node;
}

/** Words customers never read (docs/build/phase2/common.md). */
const BANNED = /\b(grok|xai|x\.ai|prompts?|tokens?|jobs?|queues?|workers?|pipelines?|rls|schemas?|tables?|provider|ingest|corpus|outliers?|baselines?|qualified|unqualified|real-time|guaranteed|verified|all posts)\b/i;

describe("the OpenAPI document", () => {
  it("is OpenAPI 3.1 with the API's base path and bearer authentication", () => {
    expect(doc.openapi).toBe("3.1.0");
    expect(doc.servers).toEqual([{ url: API_BASE_PATH }]);
    expect(API_BASE_PATH).toBe("/api/v1");
    expect(obj(obj(components.securitySchemes, "securitySchemes").bearerAuth, "bearerAuth")).toMatchObject({ type: "http", scheme: "bearer" });
    expect(openApiDocument()).toBe(openApiDocument());
    expect(JSON.parse(JSON.stringify(openApiDocument()))).toEqual(doc);
  });

  it("describes exactly the operations of the interface table, each with its permission", () => {
    const listed: string[] = [];
    for (const [path, item] of Object.entries(paths)) for (const method of Object.keys(obj(item, path))) listed.push(`${method} ${path}`);
    expect(listed.sort()).toEqual(INTERFACE_TABLE.map(([path, method]) => `${method} ${path}`).sort());

    for (const [path, method, scope] of INTERFACE_TABLE) {
      const operation = operationAt(path, method);
      if (scope === null) {
        expect(operation.security, `${method} ${path}`).toEqual([]);
        continue;
      }
      expect(operation.security, `${method} ${path}`).toEqual([{ bearerAuth: [scope] }]);
      expect(operation["x-required-scope"]).toBe(scope);
      const responses = obj(operation.responses, "responses");
      for (const status of ["401", "403", "429", "500", "503"]) expect(responses[status], `${method} ${path} ${status}`).toBeDefined();
    }
    expect(new Set(OPERATIONS.map((o) => o.id)).size).toBe(OPERATIONS.length);
    expect(OPERATIONS).toHaveLength(INTERFACE_TABLE.length - 1);
  });

  it("answers long work with 202 and an id to poll", () => {
    const accepted: [string, string, string][] = [
      ["/research", "post", "ResearchStarted"],
      ["/research/{session_id}/messages", "post", "MessageAccepted"],
      ["/investigate", "post", "ResearchStarted"],
      ["/creators/reports", "post", "CreatorReportAccepted"],
      ["/drafts", "post", "DraftAccepted"],
    ];
    for (const [path, method, component] of accepted) {
      const responses = obj(operationAt(path, method).responses, "responses");
      expect(Object.keys(responses).filter((s) => s.startsWith("2"))).toEqual(["202"]);
      const ref = obj(obj(obj(obj(responses["202"], "202").content, "content")["application/json"], "json").schema, "schema").$ref;
      expect(ref).toBe(`#/components/schemas/${component}`);
    }
    const started = obj(schemas.ResearchStarted, "ResearchStarted");
    expect(started.required).toEqual(expect.arrayContaining(["session_id", "run_id"]));
    expect(obj(schemas.DraftAccepted, "DraftAccepted").required).toEqual(["draft_id"]);
    expect(obj(schemas.CreatorReportAccepted, "CreatorReportAccepted").required).toEqual(expect.arrayContaining(["report_id"]));
  });

  it("lists answer { data, next_cursor }", () => {
    for (const name of ["TopicList", "FindingList", "LibraryPostList", "SessionList", "SavedList", "DraftList"]) {
      const list = obj(schemas[name], name);
      expect(Object.keys(obj(list.properties, `${name}.properties`)).sort(), name).toEqual(["data", "next_cursor"]);
      expect(list.required).toEqual(["data", "next_cursor"]);
    }
  });

  it("resolves every reference", () => {
    walk(doc, (value, path) => {
      if (!isObject(value) || typeof value.$ref !== "string") return;
      expect(resolvePointer(value.$ref), `${path} → ${value.$ref}`).toBeDefined();
    });
  });

  it("documents the error body, its codes, and Retry-After on 429 and 503", () => {
    const error = obj(schemas.Error, "Error");
    const inner = obj(obj(error.properties, "Error.properties").error, "error");
    const code = obj(obj(inner.properties, "error.properties").code, "code");
    expect(code.enum).toEqual([...API_ERROR_CODES]);
    const responses = obj(components.responses, "responses");
    const tooMany = obj(responses.TooManyRequests, "TooManyRequests");
    expect(Object.keys(obj(tooMany.headers, "headers"))).toEqual(expect.arrayContaining(["Retry-After", "X-RateLimit-Limit", "X-RateLimit-Remaining", "X-RateLimit-Reset"]));
    expect(String(tooMany.description)).toMatch(/rate_limited/);
    expect(String(tooMany.description)).toMatch(/allowance_reached/);
    expect(Object.keys(obj(obj(responses.Unavailable, "Unavailable").headers, "headers"))).toContain("Retry-After");
    // Success answers carry the per-minute limit headers too.
    const me = obj(obj(operationAt("/me", "get").responses, "responses")["200"], "200");
    expect(Object.keys(obj(me.headers, "headers")).sort()).toEqual(["X-RateLimit-Limit", "X-RateLimit-Remaining", "X-RateLimit-Reset"]);
  });

  it("describes request bodies and query parameters from the same schemas the endpoints use", () => {
    const research = obj(obj(obj(obj(operationAt("/research", "post").requestBody, "body").content, "content")["application/json"], "json").schema, "schema");
    expect(research.required).toEqual(["question"]);
    expect(Object.keys(obj(research.properties, "properties")).sort()).toEqual(["depth", "question", "session_id"]);

    const saved = obj(obj(obj(obj(operationAt("/saved", "post").requestBody, "body").content, "content")["application/json"], "json").schema, "schema");
    expect(Object.keys(obj(saved.properties, "properties"))).toEqual(expect.arrayContaining(["post_url", "post_id", "finding_id", "session_id", "note", "tags"]));

    const drafts = obj(obj(obj(obj(operationAt("/drafts", "post").requestBody, "body").content, "content")["application/json"], "json").schema, "schema");
    expect(Object.keys(obj(drafts.properties, "properties"))).toEqual(expect.arrayContaining(["session_id", "finding_id", "kind", "platform", "count", "instructions"]));
    expect(drafts.required).toEqual(["kind"]);

    const names = (path: string) => (operationAt(path, "get").parameters as JsonObject[]).filter((p) => p.in === "query").map((p) => p.name);
    expect(names("/feed").sort()).toEqual(["cursor", "kind", "limit", "since", "topic"]);
    expect(names("/posts").sort()).toEqual(["class", "cursor", "limit", "q", "since", "topic"]);
    const pathParams = (operationAt("/research/runs/{run_id}", "get").parameters as JsonObject[]).filter((p) => p.in === "path");
    expect(pathParams).toEqual([expect.objectContaining({ name: "run_id", required: true })]);
  });

  it("has no generator leftovers in its schemas", () => {
    walk(doc, (value, path) => {
      if (!isObject(value)) return;
      expect(value.$schema, path).toBeUndefined();
      expect(value.$id, path).toBeUndefined();
      expect(value.maximum === 9007199254740991 || value.minimum === -9007199254740991, path).toBe(false);
    });
    for (const [name, schema] of Object.entries(schemas)) {
      walk(schema, (value, path) => {
        if (isObject(value)) expect(value.additionalProperties, `${name} ${path}`).not.toBe(false);
      });
    }
  });

  it("uses customer wording in every summary and description", () => {
    walk(doc, (value, path) => {
      if (typeof value !== "string") return;
      if (!/\.(summary|description)$/.test(path)) return;
      expect(value, path).not.toMatch(BANNED);
    });
  });
});

describe("the route files", () => {
  const ROOT = join(__dirname, "..", "..", "src", "app", "api", "v1");

  function routeFile(path: string): string {
    const dir = path.replace(/\{([^}]+)\}/g, "[$1]");
    return join(ROOT, ...dir.split("/").filter(Boolean), "route.ts");
  }

  it("serve every documented operation", () => {
    for (const operation of Object.values(OPS)) {
      const file = routeFile(operation.path);
      expect(existsSync(file), file).toBe(true);
      const text = readFileSync(file, "utf8");
      expect(text, `${operation.method} in ${file}`).toMatch(new RegExp(`export (const|async function) ${operation.method}\\b`));
    }
    expect(readFileSync(routeFile("/openapi.json"), "utf8")).toMatch(/export async function GET\b/);
  });

  it("answer every other method as JSON (405) and every other path as JSON (404)", () => {
    for (const [path] of INTERFACE_TABLE) {
      const text = readFileSync(routeFile(path), "utf8");
      for (const method of ["GET", "POST", "DELETE", "PUT", "PATCH"]) {
        expect(text, `${method} in ${routeFile(path)}`).toMatch(new RegExp(`export (const|async function) ${method}\\b`));
      }
    }
    const catchAll = readFileSync(join(ROOT, "[[...path]]", "route.ts"), "utf8");
    for (const method of ["GET", "POST", "DELETE", "PUT", "PATCH"]) expect(catchAll).toMatch(new RegExp(`export const ${method} = notFoundRoute`));
  });
});
