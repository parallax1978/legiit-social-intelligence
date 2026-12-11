import "server-only";
import { z } from "zod";
import { FatalError, RetryableError } from "@/lib/errors";
import type { JobHandler, JobKind, JobPayloads } from "./types";

/**
 * The registry of job kinds: where each kind's handler lives and what its payload looks like.
 *
 * Handlers are loaded lazily, one file per kind, so the worker never pulls the research engine,
 * the background agents or the email layer into memory before a job of that kind actually runs.
 * Each handler file exports `handle`, typed with `JobHandler<"the.kind">`.
 */

type HandlerModule<K extends JobKind> = { handle: JobHandler<K> };

const LOADERS: { [K in JobKind]: () => Promise<HandlerModule<K>> } = {
  "research.plan": () => import("./handlers/research-plan"),
  "research.search": () => import("./handlers/research-search"),
  "research.evaluate": () => import("./handlers/research-evaluate"),
  "research.baseline": () => import("./handlers/research-baseline"),
  "research.synthesize": () => import("./handlers/research-synthesize"),
  "research.followup": () => import("./handlers/research-followup"),
  "content.generate": () => import("./handlers/content-generate"),
  "sweep.start": () => import("./handlers/sweep-start"),
  "sweep.finish": () => import("./handlers/sweep-finish"),
  "lens.analyze": () => import("./handlers/lens-analyze"),
  "agent.tick": () => import("./handlers/agent-tick"),
  "post.refresh": () => import("./handlers/post-refresh"),
  "brief.generate": () => import("./handlers/brief-generate"),
  "email.send": () => import("./handlers/email-send"),
  "topics.resolve": () => import("./handlers/topics-resolve"),
  "creator.report": () => import("./handlers/creator-report"),
};

/** True when `value` is a job kind this version of the application can run. */
export function isJobKind(value: unknown): value is JobKind {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(LOADERS, value);
}

/** Load the handler of one job kind. */
export async function getHandler<K extends JobKind>(kind: K): Promise<JobHandler<K>> {
  if (!isJobKind(kind)) {
    // A kind this version does not know may belong to a newer deployment that is rolling out:
    // leave the job to a worker that understands it instead of failing it for good.
    throw new RetryableError("This version of the application has no handler for this job type", { code: "handler_unknown" });
  }
  const loaded = await LOADERS[kind]();
  if (typeof loaded.handle !== "function") {
    throw new FatalError(`The handler file for "${kind}" jobs does not export handle()`, { code: "handler_missing" });
  }
  return loaded.handle;
}

/* ------------------------------------------------------------------------------------------------
 * Payload shapes
 * ---------------------------------------------------------------------------------------------- */

const id = z.string().min(1);

/**
 * What each kind's payload must contain, mirroring `JobPayloads`. A job read back from the
 * database is checked against this before its handler sees it, so a malformed row fails at once
 * with a clear reason instead of being retried into a handler that cannot use it.
 */
const PAYLOADS: { [K in JobKind]: z.ZodType<JobPayloads[K]> } = {
  "research.plan": z.object({ runId: id }),
  "research.search": z.object({ runId: id, searchId: id }),
  "research.evaluate": z.object({ runId: id, round: z.number(), reassess: z.boolean().optional() }),
  "research.baseline": z.object({ runId: id, creatorId: id }),
  "research.synthesize": z.object({ runId: id }),
  "research.followup": z.object({ messageId: id }),
  "content.generate": z.object({ draftId: id }),
  "sweep.start": z.object({ topicId: id, lenses: z.array(z.string()), reason: z.enum(["scheduled", "onboarding", "manual"]) }),
  "sweep.finish": z.object({ runId: id }),
  "lens.analyze": z.object({ runId: id, topicId: id, lens: id }),
  "agent.tick": z.object({ agent: id }),
  "post.refresh": z.object({ postIds: z.array(z.string()) }),
  "brief.generate": z.object({ userId: id, date: z.string() }),
  "email.send": z.object({ template: id, userId: z.string().nullable(), to: z.string().nullable(), data: z.record(z.string(), z.unknown()) }),
  "topics.resolve": z.object({ userId: id, text: z.string() }),
  "creator.report": z.object({ reportId: id }),
};

/**
 * Check a stored payload against its kind. Returns the payload exactly as stored (fields this
 * version does not know about are kept, so a newer deployment's jobs are not damaged).
 * Throws a FatalError that names the fields at fault — never their values, which can be customer text.
 */
export function parsePayload<K extends JobKind>(kind: K, raw: unknown): JobPayloads[K] {
  const checked = PAYLOADS[kind].safeParse(raw);
  if (!checked.success) {
    const fields = [...new Set(checked.error.issues.map((issue) => issue.path.map(String).join(".") || "payload"))].slice(0, 8);
    throw new FatalError(`This job cannot run: its payload is not valid (${fields.join(", ")})`, { code: "invalid_payload" });
  }
  return raw as JobPayloads[K];
}
