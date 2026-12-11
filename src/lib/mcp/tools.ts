import "server-only";
import type { Actor } from "@/lib/auth/actor";
import { isApiError } from "@/lib/auth/errors";
import { getTopicBySlug, isUuid } from "@/lib/corpus";
import { getCreatorReport, requestCreatorReport } from "@/lib/creators/report";
import { logEvent } from "@/lib/events";
import { listFeed } from "@/lib/feed/listing";
import { clientIp, listAllowances, peekLimit } from "@/lib/limits";
import { createDraft, getDraft } from "@/lib/research/content";
import { ResearchError, isResearchError } from "@/lib/research/errors";
import { getRunView, getSessionView, markRunViewed, postMessage, startResearch } from "@/lib/research/sessions";
import { SAVED_LIMITS, saveFinding, savePost, saveReadBucket, saveResearch, type SavedItemView } from "@/lib/saved";
import type { RateState } from "./auth";
import { TOOL_META, parseArguments, type ToolInput, type ToolName } from "./definitions";
import {
  CLASSIFICATION_OF,
  creatorReportOut,
  creatorReportSummary,
  draftOut,
  draftSummary,
  feedOut,
  isRunFinished,
  runOut,
  runSummary,
  savedOut,
  savedSummary,
  searchOut,
  sessionOut,
  sessionSummary,
  usageOut,
} from "./format";
import { searchLibrary } from "./library";
import { pollUntil, type Clock, type Sleep } from "./poll";
import { argumentErrorsAsToolResults, toolFailure, toolSuccess, type CallToolResult, type ProtocolVersion } from "./protocol";

/**
 * The twelve MCP tools: argument validation, the permission check, and a call into the same data
 * layers the app and the REST API use (research started here is recorded as coming from MCP, and
 * uses the same allowances). Failures a customer can act on come back as tool results with
 * `isError: true` and the data layer's own customer-safe message.
 */

export type ToolContext = {
  actor: Actor;
  request: Request;
  version: ProtocolVersion;
  clock: Clock;
  sleep: Sleep;
  /** Clock time by which every wait of this HTTP request must have ended. */
  deadline: number;
  /** Something was queued: the worker should be woken once the response has gone. */
  queued: () => void;
  /** A creator report is complete: the public pages showing that creator may refresh. */
  revalidateCreator: (handle: string) => void;
  /** This request's place in the per-minute request limit. */
  rate: () => RateState | null;
};

/** The outcome of tools/call: a tool result, or (before 2025-11-25) invalid arguments as a protocol error. */
export type ToolCallOutcome = { kind: "result"; result: CallToolResult } | { kind: "invalid_params"; message: string };

const DEFAULT_INVESTIGATION = "Did this post genuinely break out compared with this creator's usual results, and why did it work?";
const DAY_SECONDS = 86_400;

const NOT_FOUND = {
  run: "We couldn't find that investigation.",
  session: "We couldn't find that conversation.",
  creatorReport: "We couldn't find that creator report.",
  draft: "We couldn't find that draft.",
  topic: "That topic could not be found.",
} as const;

const GENERIC_FAILURE = "Something went wrong on our side. Please try again in a moment.";

/* ------------------------------------------------------------------------------------------------
 * Handlers
 * ---------------------------------------------------------------------------------------------- */

type Handler<N extends ToolName> = (args: ToolInput<N>, ctx: ToolContext) => Promise<CallToolResult>;

function nowOf(ctx: ToolContext): Date {
  return new Date(ctx.clock());
}

function waitOptions(ctx: ToolContext, waitSeconds: number) {
  return { waitMs: waitSeconds * 1000, deadline: ctx.deadline, clock: ctx.clock, sleep: ctx.sleep };
}

function startedResult(kind: "research" | "investigation", started: { sessionId: string; runId: string }): CallToolResult {
  const what = kind === "research" ? "Research started" : "Investigation started";
  return toolSuccess(
    `${what}. It usually takes a few minutes. Collect the report with get_research using run_id "${started.runId}" (pass wait_seconds, up to 50, to wait for it).`,
    {
      session_id: started.sessionId,
      run_id: started.runId,
      status: "queued",
      next: { tool: "get_research", arguments: { run_id: started.runId, wait_seconds: 50 } },
    },
  );
}

const handlers: { [N in ToolName]: Handler<N> } = {
  async search_library(args, ctx) {
    const now = nowOf(ctx);
    const page = await searchLibrary(ctx.actor, {
      query: args.query,
      topic: args.topic,
      classes: args.classes?.map((c) => CLASSIFICATION_OF[c]),
      since: args.since_days !== undefined ? new Date(now.getTime() - args.since_days * DAY_SECONDS * 1000) : undefined,
      limit: args.limit,
      cursor: args.cursor ?? null,
    });
    const out = searchOut(page.items, page.nextCursor, args.detail);
    return toolSuccess(out.summary, out.data);
  },

  async get_feed(args, ctx) {
    let topicId: string | undefined;
    if (args.topic !== undefined) {
      const ref = args.topic.trim();
      if (isUuid(ref)) {
        topicId = ref.toLowerCase();
      } else {
        // listFeed decides whether this customer may read the topic; an unknown slug is simply not found.
        const topic = await getTopicBySlug(ref);
        if (!topic) throw new ResearchError("not_found", NOT_FOUND.topic);
        topicId = topic.id;
      }
    }
    const page = await listFeed(ctx.actor, { topicId, kinds: args.kinds ? [...args.kinds] : undefined, limit: args.limit, cursor: args.cursor ?? null }, { now: nowOf(ctx) });
    const out = feedOut(page.items, page.nextCursor, args.detail);
    return toolSuccess(out.summary, out.data);
  },

  async start_research(args, ctx) {
    const started = await startResearch(ctx.actor, { question: args.question, depth: args.depth, sessionId: args.session_id, origin: "mcp" }, { now: nowOf(ctx) });
    ctx.queued();
    return startedResult("research", started);
  },

  async get_research(args, ctx) {
    if (args.run_id !== undefined) {
      const runId = args.run_id;
      const run = await pollUntil(() => getRunView(ctx.actor, runId), isRunFinished, waitOptions(ctx, args.wait_seconds));
      if (!run) throw new ResearchError("not_found", NOT_FOUND.run);
      if (isRunFinished(run)) await markRunViewed(ctx.actor, run.id, { now: nowOf(ctx) });
      return toolSuccess(runSummary(run), runOut(run, args.detail));
    }
    const sessionId = args.session_id ?? "";
    const session = await pollUntil(() => getSessionView(ctx.actor, sessionId), (s) => s.busy === null, waitOptions(ctx, args.wait_seconds));
    if (!session) throw new ResearchError("not_found", NOT_FOUND.session);
    const latest = session.runs.length > 0 ? session.runs[session.runs.length - 1] : null;
    if (session.busy === null && latest && isRunFinished(latest)) await markRunViewed(ctx.actor, latest.id, { now: nowOf(ctx) });
    return toolSuccess(sessionSummary(session), sessionOut(session, args.detail));
  },

  async ask_followup(args, ctx) {
    const { messageId } = await postMessage(ctx.actor, args.session_id, args.text, { now: nowOf(ctx) });
    ctx.queued();
    return toolSuccess(
      `Follow-up sent. Collect the reply with get_research using session_id "${args.session_id}" (pass wait_seconds, up to 50, to wait for it).`,
      {
        session_id: args.session_id,
        message_id: messageId,
        status: "pending",
        next: { tool: "get_research", arguments: { session_id: args.session_id, wait_seconds: 50 } },
      },
    );
  },

  async investigate_post(args, ctx) {
    const started = await startResearch(
      ctx.actor,
      { question: args.question ?? DEFAULT_INVESTIGATION, depth: args.depth, origin: "mcp", postUrl: args.post_url },
      { now: nowOf(ctx) },
    );
    ctx.queued();
    return startedResult("investigation", started);
  },

  async grade_creator(args, ctx) {
    const now = nowOf(ctx);
    const { reportId, reused } = await requestCreatorReport(ctx.actor, { handle: args.handle, via: "mcp" }, { ip: clientIp(ctx.request.headers), now });
    if (!reused) ctx.queued();
    const view = await getCreatorReport(ctx.actor, reportId, { now });
    if (!view) throw new ResearchError("not_found", NOT_FOUND.creatorReport);
    if (view.status === "complete") {
      ctx.revalidateCreator(view.handle);
      return toolSuccess(`${creatorReportSummary(view)}${reused ? " A recent report was reused at no cost." : ""}`, { ...creatorReportOut(view, "summary"), reused });
    }
    return toolSuccess(
      `The report on @${view.handle} is being prepared. Collect it with get_creator_report using report_id "${view.id}" (pass wait_seconds, up to 50, to wait for it).`,
      { ...creatorReportOut(view, "summary"), reused, next: { tool: "get_creator_report", arguments: { report_id: view.id, wait_seconds: 50 } } },
    );
  },

  async get_creator_report(args, ctx) {
    const view = await pollUntil(
      () => getCreatorReport(ctx.actor, args.report_id, { now: nowOf(ctx) }),
      (v) => v.status === "complete" || v.status === "failed",
      waitOptions(ctx, args.wait_seconds),
    );
    if (!view) throw new ResearchError("not_found", NOT_FOUND.creatorReport);
    if (view.status === "complete") ctx.revalidateCreator(view.handle);
    return toolSuccess(creatorReportSummary(view), creatorReportOut(view, args.detail));
  },

  async save_item(args, ctx) {
    const now = nowOf(ctx);
    const options = { note: args.note, tags: args.tags, source: "mcp" as const, now };
    let saved: SavedItemView;
    if (args.post_url !== undefined) {
      saved = await savePost(ctx.actor, { url: args.post_url, note: args.note, tags: args.tags, source: "mcp" }, { now });
      // A post we had not measured is read and stored at once, which can queue follow-on work.
      ctx.queued();
    } else if (args.post_id !== undefined) {
      saved = await savePost(ctx.actor, { postId: args.post_id, note: args.note, tags: args.tags, source: "mcp" }, { now });
    } else if (args.finding_id !== undefined) {
      saved = await saveFinding(ctx.actor, args.finding_id, options);
    } else {
      saved = await saveResearch(ctx.actor, args.session_id ?? "", options);
    }
    return toolSuccess(savedSummary(saved), savedOut(saved));
  },

  async create_content(args, ctx) {
    const { draftId } = await createDraft(
      ctx.actor,
      { kind: args.kind, platform: args.platform, request: args.instructions ?? "", count: args.count, sessionId: args.session_id, findingId: args.finding_id, origin: "mcp" },
      { now: nowOf(ctx) },
    );
    ctx.queued();
    return toolSuccess(`Writing has started. Collect the content with get_draft using draft_id "${draftId}" (pass wait_seconds, up to 50, to wait for it).`, {
      draft_id: draftId,
      status: "pending",
      next: { tool: "get_draft", arguments: { draft_id: draftId, wait_seconds: 50 } },
    });
  },

  async get_draft(args, ctx) {
    const draft = await pollUntil(() => getDraft(ctx.actor, args.draft_id), (d) => d.status !== "pending", waitOptions(ctx, args.wait_seconds));
    if (!draft) throw new ResearchError("not_found", NOT_FOUND.draft);
    return toolSuccess(draftSummary(draft), draftOut(draft, args.detail));
  },

  async get_usage(_args, ctx) {
    const [allowances, reads] = await Promise.all([
      listAllowances(ctx.actor),
      peekLimit(saveReadBucket(ctx.actor.userId), { limit: SAVED_LIMITS.newPostReadsPerDay, windowSeconds: DAY_SECONDS }),
    ]);
    const out = usageOut(allowances, { limit: reads.limit, used: Math.min(reads.used, reads.limit), remaining: reads.remaining, resetAt: reads.resetAt }, ctx.rate());
    return toolSuccess(out.summary, out.data);
  },
};

/* ------------------------------------------------------------------------------------------------
 * Calling a tool
 * ---------------------------------------------------------------------------------------------- */

async function run<N extends ToolName>(name: N, args: ToolInput<N>, ctx: ToolContext): Promise<CallToolResult> {
  const handler = handlers[name] as Handler<N>;
  return handler(args, ctx);
}

/** Validate, check the permission, run. Never throws for a failure the customer can act on. */
export async function callTool(name: ToolName, rawArguments: unknown, ctx: ToolContext): Promise<ToolCallOutcome> {
  const parsed = parseArguments(name, rawArguments);
  if (!parsed.ok) {
    if (argumentErrorsAsToolResults(ctx.version)) return { kind: "result", result: toolFailure("invalid_arguments", parsed.message) };
    return { kind: "invalid_params", message: parsed.message };
  }

  const scope = TOOL_META[name].scope;
  if (!ctx.actor.scopes.includes(scope)) {
    return {
      kind: "result",
      result: toolFailure("forbidden", `This API key does not have the “${scope}” permission, which ${name} needs. Create a key that includes it on the Developers page.`, {
        needs_permission: scope,
      }),
    };
  }

  try {
    return { kind: "result", result: await run(name, parsed.value, ctx) };
  } catch (err) {
    if (isResearchError(err)) return { kind: "result", result: toolFailure(err.code, err.message) };
    if (isApiError(err)) {
      const extra = err.retryAfterSeconds !== undefined ? { retry_after_seconds: err.retryAfterSeconds } : {};
      return { kind: "result", result: toolFailure(err.code, err.message, extra) };
    }
    // Never the error text: it may quote what the customer sent.
    await logEvent("error", "mcp", "An MCP tool call failed", { tool: name, error: err instanceof Error ? err.name : typeof err }, "mcp_tool_failed");
    return { kind: "result", result: toolFailure("unavailable", GENERIC_FAILURE) };
  }
}
