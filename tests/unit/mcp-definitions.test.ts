import { describe, expect, it } from "vitest";
import { MCP_TOOLS } from "@/components/marketing/developer-docs";
import { INPUT_SCHEMAS, MAX_WAIT_SECONDS, TOOL_META, TOOL_NAMES, inputJsonSchema, isToolName, listTools, parseArguments } from "@/lib/mcp/definitions";

const BANNED = /\b(grok|xai|x\.ai|prompts?|tokens?|jobs?|queues?|workers?|pipelines?|schemas?|provider|ingest|corpus|outliers?|baselines?|qualified|unqualified|real-time|guaranteed|verified)\b/i;

/** docs/INTERFACES.md §3. */
const INTERFACE: Record<string, "read" | "research" | "write"> = {
  search_library: "read",
  get_feed: "read",
  start_research: "research",
  get_research: "read",
  ask_followup: "research",
  investigate_post: "research",
  grade_creator: "research",
  get_creator_report: "read",
  save_item: "write",
  create_content: "research",
  get_draft: "read",
  get_usage: "read",
};

describe("the tool list", () => {
  it("has exactly the twelve tools of the interface, each with its documented permission", () => {
    expect([...TOOL_NAMES].sort()).toEqual(Object.keys(INTERFACE).sort());
    for (const name of TOOL_NAMES) expect(TOOL_META[name].scope, name).toBe(INTERFACE[name]);
    expect(MCP_TOOLS.map((t) => [t.name, t.scope])).toEqual(TOOL_NAMES.map((n) => [n, INTERFACE[n]]));
    expect(isToolName("get_usage")).toBe(true);
    expect(isToolName("drop_tables")).toBe(false);
  });

  it("publishes flat object schemas that every client accepts", () => {
    for (const version of ["2025-03-26", "2025-06-18", "2025-11-25"] as const) {
      const tools = listTools(version);
      expect(tools).toHaveLength(12);
      for (const tool of tools) {
        const schema = tool.inputSchema;
        expect(schema.type, tool.name).toBe("object");
        expect(schema, tool.name).not.toHaveProperty("$schema");
        for (const key of ["oneOf", "anyOf", "allOf", "not", "if", "$ref", "$defs"]) expect(schema, `${tool.name}.${key}`).not.toHaveProperty(key);
        expect(schema.additionalProperties, tool.name).toBe(false);
        expect(typeof schema.properties).toBe("object");
        for (const required of schema.required ?? []) expect(Object.keys(schema.properties)).toContain(required);
        expect(tool.annotations.title.length).toBeGreaterThan(0);
        expect(tool.annotations.destructiveHint).toBe(false);
        expect(tool.annotations.readOnlyHint).toBe(TOOL_META[tool.name].scope === "read");
        if (version === "2025-03-26") expect(tool).not.toHaveProperty("title");
        else expect(tool.title).toBe(TOOL_META[tool.name].title);
      }
    }
  });

  it("says in every description what it needs, and what is measured and what is interpretation where it returns findings", () => {
    for (const name of TOOL_NAMES) {
      const { description, scope } = TOOL_META[name];
      expect(description, name).not.toMatch(BANNED);
      expect(description, name).toContain(`the ${scope} permission`);
      expect(description.length, name).toBeLessThan(1200);
    }
    for (const name of ["search_library", "get_feed", "get_research", "grade_creator", "get_creator_report"] as const) {
      expect(TOOL_META[name].description, name).toMatch(/Measured/);
      expect(TOOL_META[name].description, name).toMatch(/Interpretation/);
    }
    for (const name of TOOL_NAMES) {
      const schema = inputJsonSchema(name);
      for (const [field, value] of Object.entries(schema.properties)) {
        const text = JSON.stringify(value);
        expect(text, `${name}.${field}`).not.toMatch(BANNED);
      }
    }
  });

  it("documents the waits and the required fields", () => {
    for (const name of ["get_research", "get_creator_report", "get_draft"] as const) {
      const wait = inputJsonSchema(name).properties.wait_seconds as Record<string, unknown>;
      expect(wait).toMatchObject({ type: "integer", minimum: 0, maximum: MAX_WAIT_SECONDS, default: 0 });
    }
    expect(inputJsonSchema("start_research").required).toEqual(["question"]);
    expect(inputJsonSchema("ask_followup").required).toEqual(["session_id", "text"]);
    expect(inputJsonSchema("investigate_post").required).toEqual(["post_url"]);
    expect(inputJsonSchema("grade_creator").required).toEqual(["handle"]);
    expect(inputJsonSchema("create_content").required).toEqual(["kind"]);
    expect(inputJsonSchema("get_usage")).toEqual({ type: "object", properties: {}, additionalProperties: false });
  });
});

describe("arguments", () => {
  it("fills in defaults", () => {
    expect(parseArguments("search_library", {})).toEqual({ ok: true, value: { limit: 10, detail: "summary" } });
    expect(parseArguments("get_research", { run_id: "r" })).toEqual({ ok: true, value: { run_id: "r", wait_seconds: 0, detail: "summary" } });
    expect(parseArguments("get_usage", undefined)).toEqual({ ok: true, value: {} });
    expect(parseArguments("start_research", { question: "  What works?  " })).toEqual({ ok: true, value: { question: "What works?" } });
  });

  it("checks the rules a schema cannot show: exactly one of several fields", () => {
    expect(parseArguments("get_research", {}).ok).toBe(false);
    expect(parseArguments("get_research", { run_id: "a", session_id: "b" }).ok).toBe(false);
    expect(parseArguments("get_research", { session_id: "b" }).ok).toBe(true);
    expect(parseArguments("save_item", { post_url: "https://x.com/a/status/1", finding_id: "f" }).ok).toBe(false);
    expect(parseArguments("save_item", { note: "only a note" }).ok).toBe(false);
    expect(parseArguments("save_item", { finding_id: "f", tags: ["ideas"] }).ok).toBe(true);
    expect(parseArguments("create_content", { kind: "hooks" }).ok).toBe(false);
    expect(parseArguments("create_content", { kind: "hooks", session_id: "s", finding_id: "f" }).ok).toBe(false);
    expect(parseArguments("create_content", { kind: "hooks", finding_id: "f" }).ok).toBe(true);
  });

  it("refuses bad values and unknown arguments with messages a customer can act on", () => {
    const cases: [Parameters<typeof parseArguments>[0], unknown, RegExp][] = [
      ["get_research", { run_id: "r", wait_seconds: 51 }, /wait_seconds: Can be at most 50\./],
      ["get_research", { run_id: "r", wait_seconds: 1.5 }, /wait_seconds: Must be a whole number\./],
      ["search_library", { limit: 26 }, /limit: Can be at most 25\./],
      ["search_library", { classes: ["low_reach"] }, /classes\.0: Invalid option/],
      ["search_library", { surprise: true }, /Unknown argument: surprise\./],
      ["start_research", { question: "hi" }, /question: Ask a question of at least 3 characters\./],
      ["start_research", {}, /question:/],
      ["create_content", { kind: "essay", session_id: "s" }, /kind: Invalid option/],
      ["save_item", { post_id: "p", tags: Array.from({ length: 9 }, (_, i) => `t${i}`) }, /up to 8 tags/],
    ];
    for (const [name, args, message] of cases) {
      const parsed = parseArguments(name, args);
      expect(parsed.ok, `${name} ${JSON.stringify(args)}`).toBe(false);
      if (!parsed.ok) {
        expect(parsed.message).toMatch(message);
        expect(parsed.message.startsWith(`The arguments for ${name} are not valid.`)).toBe(true);
      }
    }
  });

  it("keeps the published schema and the checked schema the same", () => {
    for (const name of TOOL_NAMES) {
      const published = Object.keys(inputJsonSchema(name).properties).sort();
      const checked = Object.keys(INPUT_SCHEMAS[name].shape).sort();
      expect(published, name).toEqual(checked);
    }
  });
});
