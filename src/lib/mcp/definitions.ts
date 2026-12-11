/**
 * The twelve MCP tools as clients see them: name, title, description, the permission (API-key scope)
 * each needs, and the input schema, written once in zod and published as JSON Schema.
 *
 * Input schemas are flat objects with no top-level oneOf/anyOf/allOf (several clients refuse
 * those). Rules such as "exactly one of these fields" are checked by zod refinements, which do not
 * appear in the published schema; the descriptions say them in words instead.
 *
 * Descriptions are customer-facing: they say plainly what is measured and what is interpretation.
 *
 * Pure: no I/O.
 */
import { z } from "zod";
import { SAVED_LIMITS } from "@/lib/saved/types";
import type { ProtocolVersion } from "./protocol";

export type ToolScope = "read" | "research" | "write";

export const TOOL_NAMES = [
  "search_library",
  "get_feed",
  "start_research",
  "get_research",
  "ask_followup",
  "investigate_post",
  "grade_creator",
  "get_creator_report",
  "save_item",
  "create_content",
  "get_draft",
  "get_usage",
] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

export function isToolName(value: unknown): value is ToolName {
  return typeof value === "string" && (TOOL_NAMES as readonly string[]).includes(value);
}

/** Longest wait a tool call may ask for. Each HTTP request also has an overall budget (see server.ts). */
export const MAX_WAIT_SECONDS = 50;

/** Classes a post can be searched by, in customer words. Low reach posts are never search results. */
export const SEARCH_CLASSES = ["breakout", "high_performer", "emerging", "discussion"] as const;
export type SearchClass = (typeof SEARCH_CLASSES)[number];

export const FEED_KINDS = ["standout_post", "emerging_topic", "trend", "pattern", "audience_voice", "debate", "opportunity", "creator_to_watch"] as const;
export const DEPTHS = ["quick", "standard", "deep"] as const;
export const DRAFT_KINDS = ["post", "thread", "hooks", "angles", "video_concept", "script", "image_concept", "calendar"] as const;
export const DRAFT_PLATFORMS = ["x", "linkedin", "instagram", "tiktok", "youtube", "facebook", "threads", "any"] as const;

/* ------------------------------------------------------------------------------------------------
 * Shared fields
 * ---------------------------------------------------------------------------------------------- */

const detail = z
  .enum(["summary", "full"])
  .default("summary")
  .describe('"summary" (default) returns the essentials; "full" returns everything, which can be long.');

const waitSeconds = z
  .number()
  .int("Must be a whole number.")
  .min(0, "Cannot be negative.")
  .max(MAX_WAIT_SECONDS, `Can be at most ${MAX_WAIT_SECONDS}.`)
  .default(0)
  .describe(`Wait up to this many seconds (0–${MAX_WAIT_SECONDS}) for it to finish before answering. 0 answers at once.`);

const limit = (max: number, fallback: number) =>
  z
    .number()
    .int("Must be a whole number.")
    .min(1, "Must be at least 1.")
    .max(max, `Can be at most ${max}.`)
    .default(fallback)
    .describe(`How many to return (1–${max}, default ${fallback}).`);

const cursor = z.string().min(1).max(500).describe("The next_cursor of the previous page, to read the next page.");

const id = (what: string) => z.string().trim().min(1, `Give the ${what}.`).max(100, `That is not a valid ${what}.`);

/** Exactly one of `fields` must be present (and not blank). */
function exactlyOne(fields: readonly string[], message: string) {
  return (value: Record<string, unknown>, ctx: z.RefinementCtx) => {
    const given = fields.filter((f) => {
      const v = value[f];
      return typeof v === "string" ? v.trim() !== "" : v !== undefined;
    });
    if (given.length !== 1) ctx.addIssue({ code: "custom", message, path: [] });
  };
}

/* ------------------------------------------------------------------------------------------------
 * Input schemas
 * ---------------------------------------------------------------------------------------------- */

export const INPUT_SCHEMAS = {
  search_library: z.strictObject({
    query: z
      .string()
      .trim()
      .min(1, "Cannot be empty.")
      .max(200, "Keep query to 200 characters or fewer.")
      .optional()
      .describe('Words to look for in the post text. Every word must appear; use "quotes" for a phrase and -word to leave a word out.'),
    topic: z.string().trim().min(1).max(120).optional().describe("Only posts on this topic: its id or slug. It must be a topic you follow or one with a public page."),
    classes: z
      .array(z.enum(SEARCH_CLASSES))
      .min(1, "Choose at least one class.")
      .max(SEARCH_CLASSES.length)
      .optional()
      .describe("Only posts of these classes. Default: all four. breakout and high_performer are the classes that can count as proof."),
    since_days: z
      .number()
      .int("Must be a whole number.")
      .min(1, "Must be at least 1.")
      .max(365, "Can be at most 365.")
      .optional()
      .describe("Only posts published in the last this-many days."),
    limit: limit(25, 10),
    cursor: cursor.optional(),
    detail,
  }),

  get_feed: z.strictObject({
    topic: z.string().trim().min(1).max(120).optional().describe("One topic: its id or slug. It must be a topic you follow or one with a public page. Default: every topic you follow."),
    kinds: z.array(z.enum(FEED_KINDS)).min(1).max(FEED_KINDS.length).optional().describe("Only findings of these kinds."),
    limit: limit(25, 10),
    cursor: cursor.optional(),
    detail,
  }),

  start_research: z.strictObject({
    question: z
      .string()
      .trim()
      .min(3, "Ask a question of at least 3 characters.")
      .max(2000, "Keep the question to 2,000 characters or fewer.")
      .describe("What you want to know, in plain words, e.g. “What hooks are working for B2B SaaS founders on X right now?”"),
    depth: z.enum(DEPTHS).optional().describe("quick: one round of searching. standard (default): several angles. deep: more angles, rounds and creators; takes longer."),
    session_id: id("session id").optional().describe("Continue this research conversation instead of starting a new one."),
  }),

  get_research: z
    .strictObject({
      run_id: id("run id").optional().describe("The run_id from start_research or investigate_post."),
      session_id: id("session id").optional().describe("A conversation: answers with its latest research and the latest replies, including answers to ask_followup."),
      wait_seconds: waitSeconds,
      detail,
    })
    .superRefine(exactlyOne(["run_id", "session_id"], "Give exactly one of run_id or session_id.")),

  ask_followup: z.strictObject({
    session_id: id("session id").describe("The research conversation to continue."),
    text: z.string().trim().min(1, "Write the follow-up question.").max(2000, "Keep the question to 2,000 characters or fewer.").describe("The follow-up question."),
  }),

  investigate_post: z.strictObject({
    post_url: z.string().trim().min(1, "Give the link to the post.").max(500).describe("Link to one post on X, e.g. https://x.com/name/status/1234567890123456789."),
    question: z.string().trim().min(3, "Ask a question of at least 3 characters.").max(2000).optional().describe("What to find out about it. Default: whether it genuinely broke out, and why it worked."),
    depth: z.enum(DEPTHS).optional().describe("quick, standard (default) or deep."),
  }),

  grade_creator: z.strictObject({
    handle: z.string().trim().min(1, "Give the account's handle.").max(200).describe("A public X account: @name, name, or a link to its profile."),
  }),

  get_creator_report: z.strictObject({
    report_id: id("report id").describe("The report_id from grade_creator."),
    wait_seconds: waitSeconds,
    detail,
  }),

  save_item: z
    .strictObject({
      post_url: z.string().trim().min(1).max(500).optional().describe("Link to any post on X."),
      post_id: id("post id").optional().describe("A post's post_id from search_library, get_feed or a report."),
      finding_id: id("finding id").optional().describe("A finding's id from get_feed."),
      session_id: id("session id").optional().describe("A research conversation."),
      note: z.string().max(SAVED_LIMITS.noteMax, `Notes can be up to ${SAVED_LIMITS.noteMax} characters.`).optional().describe(`A private note (up to ${SAVED_LIMITS.noteMax} characters).`),
      tags: z
        .array(z.string().max(SAVED_LIMITS.tagMax, `Each tag can be up to ${SAVED_LIMITS.tagMax} characters.`))
        .max(SAVED_LIMITS.maxTags, `You can add up to ${SAVED_LIMITS.maxTags} tags.`)
        .optional()
        .describe(`Up to ${SAVED_LIMITS.maxTags} private tags: letters, numbers, spaces and dashes.`),
    })
    .superRefine(exactlyOne(["post_url", "post_id", "finding_id", "session_id"], "Give exactly one of post_url, post_id, finding_id or session_id.")),

  create_content: z
    .strictObject({
      session_id: id("session id").optional().describe("Build on this research conversation's latest report."),
      finding_id: id("finding id").optional().describe("Build on this finding from get_feed."),
      kind: z.enum(DRAFT_KINDS).describe("What to write: post, thread, hooks, angles, video_concept, script, image_concept or calendar."),
      platform: z.enum(DRAFT_PLATFORMS).optional().describe("Where it will be published. Default: any."),
      count: z.number().int("Must be a whole number.").min(1, "Ask for at least 1 item.").max(31, "Ask for at most 31 items.").optional().describe("How many items (1–31)."),
      instructions: z.string().trim().max(1000, "Keep the instructions to 1,000 characters or fewer.").optional().describe("Anything the drafts should do: audience, tone, offer, length."),
    })
    .superRefine(exactlyOne(["session_id", "finding_id"], "Give exactly one of session_id or finding_id.")),

  get_draft: z.strictObject({
    draft_id: id("draft id").describe("The draft_id from create_content."),
    wait_seconds: waitSeconds,
    detail,
  }),

  get_usage: z.strictObject({}),
} satisfies Record<ToolName, z.ZodType>;

export type ToolInput<N extends ToolName> = z.output<(typeof INPUT_SCHEMAS)[N]>;

/* ------------------------------------------------------------------------------------------------
 * Descriptions
 * ---------------------------------------------------------------------------------------------- */

const MEASURED_POST =
  "Measured, per post: its text, author and follower count; views, likes, replies, reposts, quotes and bookmarks as we observed them at numbers_observed_at (null means we did not see that number, never zero); " +
  "and its class: breakout (far above the creator's own usual results), high_performer (strong reach for the subject), emerging (an early signal, not proof) or discussion (on-topic conversation with ordinary reach). " +
  "counts_as_proof says whether a post may be cited as proof of what works.";

type ToolMeta = {
  title: string;
  scope: ToolScope;
  description: string;
  /** Behaviour hints for clients (MCP tool annotations). */
  readOnly: boolean;
  idempotent: boolean;
};

export const TOOL_META: Record<ToolName, ToolMeta> = {
  search_library: {
    title: "Search measured posts",
    scope: "read",
    readOnly: true,
    idempotent: true,
    description:
      "Search the posts on X that Legiit Intelligence has measured, by words, topic, class and how recent they are; strongest first. " +
      `${MEASURED_POST} Interpretation: with detail "full", a short reading of how each post is built (hook, format, angle). ` +
      "Results are what we found, not a complete count of everything posted. Needs an API key with the read permission.",
  },
  get_feed: {
    title: "Current findings",
    scope: "read",
    readOnly: true,
    idempotent: true,
    description:
      "Current findings for the topics you follow (or one topic), most recently confirmed first. Each finding has a kind (standout post, emerging subject, trend, what keeps working, " +
      "from the audience, debate, idea for you, creator to watch), an evidence level (signal = early; demonstrated = repeated across independent creators), and how many independent creators and posts it rests on. " +
      "Measured: the supporting posts and their numbers. Interpretation: titles, summaries, takeaways and ideas, written from those posts. Needs an API key with the read permission.",
  },
  start_research: {
    title: "Start research",
    scope: "research",
    readOnly: false,
    idempotent: false,
    description:
      "Start research on a question about what is working on X. Answers at once with session_id and run_id; the research itself takes a few minutes. " +
      "Collect the report with get_research (pass wait_seconds to wait for it). Uses one research run from today's allowance; a deep dive also uses a deep research run. " +
      "Needs an API key with the research permission.",
  },
  get_research: {
    title: "Get research",
    scope: "read",
    readOnly: true,
    idempotent: true,
    description:
      "The status of research and, once it has finished, its report. Give run_id, or session_id for a conversation's latest research and replies (including answers to ask_followup). " +
      `wait_seconds (up to ${MAX_WAIT_SECONDS}) waits for it to finish before answering; if it is still running, call again. ` +
      "Measured: the posts in the report's evidence, with their numbers and class. Interpretation: the headline, answer, findings, patterns, trends and ideas, which cite posts as [P1], [P2]. " +
      'The default summary leaves parts of the report out; ask for detail "full" for all of it. Needs an API key with the read permission.',
  },
  ask_followup: {
    title: "Ask a follow-up",
    scope: "research",
    readOnly: false,
    idempotent: false,
    description:
      "Ask a follow-up question in a research conversation. It is answered from the evidence already gathered where that is enough, otherwise with new research. " +
      "Answers at once with message_id; collect the reply with get_research and the session_id (pass wait_seconds). " +
      "Once the conversation has a finished report, uses one follow-up from today's allowance. Needs an API key with the research permission.",
  },
  investigate_post: {
    title: "Investigate a post",
    scope: "research",
    readOnly: false,
    idempotent: false,
    description:
      "Research one post on X by its link: whether it genuinely broke out compared with its creator's usual results, and why it may have worked. " +
      "Answers at once with session_id and run_id; collect the report with get_research (pass wait_seconds). Uses one research run from today's allowance. " +
      "Needs an API key with the research permission.",
  },
  grade_creator: {
    title: "Grade a creator",
    scope: "research",
    readOnly: false,
    idempotent: false,
    description:
      "Start a creator report for a public X account. Measured: a grade from A to D built from measured parts (standout posts, reach, interaction, consistency, posting rhythm), " +
      "the account's statistics and its strongest posts. Interpretation: the written assessment and recommendations. Based on public posts we could read, never private analytics. " +
      "Answers at once with report_id; collect it with get_creator_report (pass wait_seconds). A recent report on the same account is reused at no cost; " +
      "otherwise uses one creator report from today's allowance. Needs an API key with the research permission.",
  },
  get_creator_report: {
    title: "Get a creator report",
    scope: "read",
    readOnly: true,
    idempotent: true,
    description:
      "A creator report's status and, once complete, the result. Measured: the grade and its parts, the account's statistics and its strongest posts with their numbers. " +
      `Interpretation: the written assessment and recommendations. wait_seconds (up to ${MAX_WAIT_SECONDS}) waits for it to finish. ` +
      'detail "full" returns every part. Needs an API key with the read permission.',
  },
  save_item: {
    title: "Save to your library",
    scope: "write",
    readOnly: false,
    idempotent: true,
    description:
      "Save a post, a finding or a research conversation to your Saved library, with an optional private note and tags. Give exactly one of post_url (any post on X), " +
      "post_id, finding_id or session_id. Saving the same thing again keeps one copy. A post we have not measured yet is read and measured first: that needs a confirmed email " +
      `address and uses one of ${SAVED_LIMITS.newPostReadsPerDay} such reads a day. Needs an API key with the write permission.`,
  },
  create_content: {
    title: "Create content",
    scope: "research",
    readOnly: false,
    idempotent: false,
    description:
      "Write original content (posts, a thread, hooks, angles, video concepts, a script, image concepts or a content calendar) from a research conversation's latest report or from a finding. " +
      "Give exactly one of session_id or finding_id. The drafts are interpretation: new writing built on the measured posts they cite, never copies of them. " +
      "Answers at once with draft_id; collect it with get_draft (pass wait_seconds). Uses one draft from today's allowance. Needs an API key with the research permission.",
  },
  get_draft: {
    title: "Get content",
    scope: "read",
    readOnly: true,
    idempotent: true,
    description:
      `Content asked for with create_content: its status and, once ready, the drafts and the posts they draw on. wait_seconds (up to ${MAX_WAIT_SECONDS}) waits for it to be ready. ` +
      'Drafts are always returned whole; detail "full" adds every measure of the posts they draw on. Needs an API key with the read permission.',
  },
  get_usage: {
    title: "Remaining allowances",
    scope: "read",
    readOnly: true,
    idempotent: true,
    description:
      "What you have left today: research runs, deep research runs, follow-ups, creator reports, drafts, research runs started through the API or MCP, " +
      "and reads of posts we have not measured yet; plus this minute's requests. Daily allowances reset at midnight UTC. Needs an API key with the read permission.",
  },
};

/* ------------------------------------------------------------------------------------------------
 * tools/list
 * ---------------------------------------------------------------------------------------------- */

export type JsonSchemaObject = { type: "object"; properties: Record<string, unknown>; required?: string[]; additionalProperties?: boolean } & Record<string, unknown>;

export type ToolListing = {
  name: ToolName;
  title?: string;
  description: string;
  inputSchema: JsonSchemaObject;
  annotations: { title: string; readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };
};

/** The JSON Schema of a tool's input, as published (no "$schema" key, always an object schema). */
export function inputJsonSchema(name: ToolName): JsonSchemaObject {
  const generated = z.toJSONSchema(INPUT_SCHEMAS[name], { io: "input", target: "draft-2020-12" }) as Record<string, unknown>;
  const { $schema: _ignored, ...rest } = generated;
  void _ignored;
  const properties = rest.properties && typeof rest.properties === "object" ? (rest.properties as Record<string, unknown>) : {};
  return { ...rest, type: "object", properties };
}

let cachedSchemas: Map<ToolName, JsonSchemaObject> | null = null;

function schemaOf(name: ToolName): JsonSchemaObject {
  if (!cachedSchemas) cachedSchemas = new Map(TOOL_NAMES.map((n) => [n, inputJsonSchema(n)]));
  const schema = cachedSchemas.get(name);
  if (!schema) throw new Error(`No schema for tool ${name}`);
  return schema;
}

/** The tool list for `tools/list`. Tool titles are a 2025-06-18 addition; older versions get them only as annotations. */
export function listTools(version: ProtocolVersion): ToolListing[] {
  return TOOL_NAMES.map((name) => {
    const meta = TOOL_META[name];
    const listing: ToolListing = {
      name,
      description: meta.description,
      inputSchema: schemaOf(name),
      annotations: {
        title: meta.title,
        readOnlyHint: meta.readOnly,
        destructiveHint: false,
        idempotentHint: meta.idempotent,
        // Research and creator reports read public posts on X beyond what is stored.
        openWorldHint: !meta.readOnly,
      },
    };
    if (version !== "2025-03-26") listing.title = meta.title;
    return listing;
  });
}

/* ------------------------------------------------------------------------------------------------
 * Argument validation
 * ---------------------------------------------------------------------------------------------- */

export type ParsedArguments<N extends ToolName> = { ok: true; value: ToolInput<N> } | { ok: false; message: string };

/** Validate a tool's arguments. The message names each problem in words a customer can act on. */
export function parseArguments<N extends ToolName>(name: N, args: unknown): ParsedArguments<N> {
  const parsed = INPUT_SCHEMAS[name].safeParse(args ?? {});
  if (parsed.success) return { ok: true, value: parsed.data as ToolInput<N> };
  const problems: string[] = [];
  for (const issue of parsed.error.issues) {
    const field = issue.path.map(String).join(".");
    const text = issue.code === "unrecognized_keys" ? `Unknown argument${issue.keys.length === 1 ? "" : "s"}: ${issue.keys.join(", ")}.` : issue.message;
    const sentence = /[.!?]$/.test(text) ? text : `${text}.`;
    const line = field && issue.code !== "unrecognized_keys" ? `${field}: ${sentence}` : sentence;
    if (!problems.includes(line)) problems.push(line);
    if (problems.length >= 5) break;
  }
  return { ok: false, message: `The arguments for ${name} are not valid. ${problems.join(" ")}`.trim() };
}
