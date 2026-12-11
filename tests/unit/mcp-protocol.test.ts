import { describe, expect, it } from "vitest";
import {
  FALLBACK_PROTOCOL_VERSION,
  RPC_ERROR,
  SERVER_INSTRUCTIONS,
  SUPPORTED_PROTOCOL_VERSIONS,
  acceptsJson,
  allowsBatch,
  argumentErrorsAsToolResults,
  classifyMessage,
  initializeResult,
  isJsonContentType,
  negotiateVersion,
  originAllowed,
  originOf,
  parseBody,
  requestedInitializeVersion,
  rpcError,
  rpcResult,
  toolFailure,
  toolSuccess,
} from "@/lib/mcp/protocol";

const BANNED = /\b(grok|xai|x\.ai|prompts?|tokens?|jobs?|queues?|workers?|pipelines?|schemas?|provider|ingest|corpus|outliers?|baselines?|qualified|unqualified|real-time|guaranteed|verified)\b/i;

describe("version negotiation", () => {
  it("answers with the client's version when it is one this server speaks", () => {
    for (const version of SUPPORTED_PROTOCOL_VERSIONS) expect(negotiateVersion(version)).toBe(version);
  });

  it("falls back to 2025-06-18 for anything else", () => {
    expect(FALLBACK_PROTOCOL_VERSION).toBe("2025-06-18");
    for (const value of ["2024-11-05", "2026-01-01", "", "latest", 20250618, null, undefined, {}]) expect(negotiateVersion(value)).toBe("2025-06-18");
  });

  it("allows batches only in 2025-03-26 and reports argument errors as tool results only from 2025-11-25", () => {
    expect(allowsBatch("2025-03-26")).toBe(true);
    expect(allowsBatch("2025-06-18")).toBe(false);
    expect(allowsBatch("2025-11-25")).toBe(false);
    expect(argumentErrorsAsToolResults("2025-03-26")).toBe(false);
    expect(argumentErrorsAsToolResults("2025-06-18")).toBe(false);
    expect(argumentErrorsAsToolResults("2025-11-25")).toBe(true);
  });

  it("builds the initialize result: tools only, no list changes, server name and plain instructions", () => {
    const result = initializeResult("2025-03-26");
    expect(result).toMatchObject({
      protocolVersion: "2025-03-26",
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "legiit-intelligence" },
    });
    expect(Object.keys(result.capabilities)).toEqual(["tools"]);
    expect(typeof result.serverInfo.version).toBe("string");
    expect(initializeResult("1999-01-01").protocolVersion).toBe("2025-06-18");
    expect(SERVER_INSTRUCTIONS).not.toMatch(BANNED);
    expect(SERVER_INSTRUCTIONS).toMatch(/Measured/);
    expect(SERVER_INSTRUCTIONS).toMatch(/Interpretation/);
    expect(SERVER_INSTRUCTIONS.length).toBeLessThan(1200);
  });

  it("finds the version a lone initialize request asks for", () => {
    const parsed = parseBody(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } }));
    expect(parsed.ok && requestedInitializeVersion(parsed.messages)).toBe("2025-11-25");
    const other = parseBody(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }));
    expect(other.ok && requestedInitializeVersion(other.messages)).toBeUndefined();
  });
});

describe("JSON-RPC messages", () => {
  it("classifies requests, notifications and responses", () => {
    expect(classifyMessage({ jsonrpc: "2.0", id: 7, method: "ping" })).toEqual({ kind: "request", id: 7, method: "ping", params: undefined });
    expect(classifyMessage({ jsonrpc: "2.0", id: "a-1", method: "tools/list", params: {} })).toMatchObject({ kind: "request", id: "a-1" });
    expect(classifyMessage({ jsonrpc: "2.0", method: "notifications/initialized" })).toMatchObject({ kind: "notification", method: "notifications/initialized" });
    expect(classifyMessage({ jsonrpc: "2.0", id: 3, result: {} })).toEqual({ kind: "response", id: 3 });
    expect(classifyMessage({ jsonrpc: "2.0", id: 3, error: { code: 1, message: "x" } })).toEqual({ kind: "response", id: 3 });
  });

  it("refuses malformed messages, echoing a usable id", () => {
    expect(classifyMessage("ping")).toMatchObject({ kind: "invalid", id: null });
    expect(classifyMessage([1])).toMatchObject({ kind: "invalid", id: null });
    expect(classifyMessage({ id: 1, method: "ping" })).toMatchObject({ kind: "invalid", id: 1 });
    expect(classifyMessage({ jsonrpc: "1.0", id: 1, method: "ping" })).toMatchObject({ kind: "invalid", id: 1 });
    expect(classifyMessage({ jsonrpc: "2.0", id: 2, method: 5 })).toMatchObject({ kind: "invalid", id: 2 });
    expect(classifyMessage({ jsonrpc: "2.0", id: 2, method: "" })).toMatchObject({ kind: "invalid", id: 2 });
    expect(classifyMessage({ jsonrpc: "2.0", id: 2, method: "ping", params: [1, 2] })).toMatchObject({ kind: "invalid", id: 2 });
    expect(classifyMessage({ jsonrpc: "2.0", id: null, method: "ping" })).toMatchObject({ kind: "invalid", id: null });
    expect(classifyMessage({ jsonrpc: "2.0", id: 1.5, method: "ping" })).toMatchObject({ kind: "invalid", id: null });
    expect(classifyMessage({ jsonrpc: "2.0", id: { a: 1 }, method: "ping" })).toMatchObject({ kind: "invalid", id: null });
    expect(classifyMessage({ jsonrpc: "2.0", id: 4 })).toMatchObject({ kind: "invalid", id: 4 });
  });

  it("parses one message or a batch, and reports bad JSON and empty batches", () => {
    const bad = parseBody("{not json");
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: RPC_ERROR.parseError } });
    const empty = parseBody("[]");
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.error.error.code).toBe(RPC_ERROR.invalidRequest);
    const one = parseBody(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }));
    expect(one).toMatchObject({ ok: true, batch: false });
    const many = parseBody(JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "ping" }, { jsonrpc: "2.0", method: "notifications/initialized" }, 5]));
    expect(many.ok && many.batch).toBe(true);
    if (many.ok) expect(many.messages.map((m) => m.kind)).toEqual(["request", "notification", "invalid"]);
  });

  it("shapes results and errors", () => {
    expect(rpcResult(1, { a: 1 })).toEqual({ jsonrpc: "2.0", id: 1, result: { a: 1 } });
    expect(rpcError("x", -32601, "Method not found")).toEqual({ jsonrpc: "2.0", id: "x", error: { code: -32601, message: "Method not found" } });
    expect(rpcError(null, -32001, "No", { code: "unauthorized" })).toEqual({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "No", data: { code: "unauthorized" } } });
  });
});

describe("HTTP checks", () => {
  const allowed = ["https://intel.example.com"];

  it("allows requests without an Origin and from the site itself, and refuses every other origin", () => {
    expect(originAllowed(null, allowed)).toBe(true);
    expect(originAllowed("", allowed)).toBe(true);
    expect(originAllowed("https://intel.example.com", allowed)).toBe(true);
    expect(originAllowed("https://INTEL.example.com", allowed)).toBe(true);
    expect(originAllowed("https://evil.example.com", allowed)).toBe(false);
    expect(originAllowed("http://intel.example.com", allowed)).toBe(false);
    expect(originAllowed("https://intel.example.com:8443", allowed)).toBe(false);
    expect(originAllowed("null", allowed)).toBe(false);
    expect(originAllowed("chrome-extension://abc", allowed)).toBe(false);
    expect(originAllowed("http://localhost:3000", [])).toBe(false);
  });

  it("reads the origin of a site address", () => {
    expect(originOf("https://intel.example.com/some/path?x=1")).toBe("https://intel.example.com");
    expect(originOf("http://localhost:3000")).toBe("http://localhost:3000");
    expect(originOf("ftp://x")).toBeNull();
    expect(originOf("not a url")).toBeNull();
  });

  it("accepts clients that can read JSON", () => {
    expect(acceptsJson(null)).toBe(true);
    expect(acceptsJson("")).toBe(true);
    expect(acceptsJson("application/json, text/event-stream")).toBe(true);
    expect(acceptsJson("text/event-stream, application/json;q=0.9")).toBe(true);
    expect(acceptsJson("*/*")).toBe(true);
    expect(acceptsJson("application/*")).toBe(true);
    expect(acceptsJson("text/event-stream")).toBe(false);
    expect(acceptsJson("text/html")).toBe(false);
  });

  it("reads JSON bodies only", () => {
    expect(isJsonContentType(null)).toBe(true);
    expect(isJsonContentType("application/json")).toBe(true);
    expect(isJsonContentType("Application/JSON; charset=utf-8")).toBe(true);
    expect(isJsonContentType("application/vnd.api+json")).toBe(true);
    expect(isJsonContentType("text/plain")).toBe(false);
    expect(isJsonContentType("application/x-www-form-urlencoded")).toBe(false);
  });
});

describe("tool results", () => {
  it("carries a summary and the same data as JSON text, plus structured content", () => {
    const result = toolSuccess("Two posts found.", { count: 2 });
    expect(result).toEqual({
      content: [
        { type: "text", text: "Two posts found." },
        { type: "text", text: JSON.stringify({ count: 2 }) },
      ],
      structuredContent: { count: 2 },
      isError: false,
    });
  });

  it("carries a failure as a result with isError and a customer-safe message", () => {
    const result = toolFailure("paused", "New research is paused for a short while.", { retry_after_seconds: 30 });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: "text", text: "New research is paused for a short while." }]);
    expect(result.structuredContent).toEqual({ error: { code: "paused", message: "New research is paused for a short while.", retry_after_seconds: 30 } });
  });
});
