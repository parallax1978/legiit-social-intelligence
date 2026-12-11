import "server-only";
import { ResearchError } from "@/lib/research/errors";
import { deleteSession, getRunView, getSessionView, listSessions, postMessage, startResearch, type SessionOrigin } from "@/lib/research/sessions";
import { endpoint, type ClientKind } from "../http";
import { toApiRun, toApiSession, toApiSessionSummary } from "../mappers";
import { OPS } from "../spec";

/** The question asked when POST /investigate is sent without one. */
export const DEFAULT_INVESTIGATE_QUESTION = "Why did this post perform the way it did, and what can I learn from it?";

function originOf(client: ClientKind): SessionOrigin {
  return client === "extension" ? "extension" : "api";
}

function idParam(value: string | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

/** POST /research { question, depth?, session_id? } — 202 { session_id, run_id, message_id }. */
export const startResearchHandler = endpoint(OPS.startResearch, async ({ actor, body, client, now, wake }) => {
  const started = await startResearch(
    actor,
    { question: body.question, depth: body.depth, sessionId: body.session_id?.trim().toLowerCase(), origin: originOf(client) },
    { now },
  );
  wake();
  return { status: 202, body: { session_id: started.sessionId, run_id: started.runId, message_id: started.messageId } };
});

/** GET /research — the account's sessions, most recently active first. */
export const listResearch = endpoint(OPS.listResearch, async ({ actor, query }) => {
  const page = await listSessions(actor, { limit: query.limit, cursor: query.cursor ?? null, saved: query.saved, status: query.status });
  return { status: 200, body: { data: page.items.map(toApiSessionSummary), next_cursor: page.nextCursor } };
});

/** GET /research/{session_id} — the session with its messages and every investigation's report. */
export const getResearch = endpoint(OPS.getResearch, async ({ actor, params }) => {
  const session = await getSessionView(actor, idParam(params.session_id));
  if (!session) throw new ResearchError("not_found", "We couldn't find that research.");
  return { status: 200, body: toApiSession(session) };
});

/** GET /research/runs/{run_id} — status, progress and (when finished) the report. */
export const getRun = endpoint(OPS.getRun, async ({ actor, params }) => {
  const run = await getRunView(actor, idParam(params.run_id));
  if (!run) throw new ResearchError("not_found", "We couldn't find that investigation.");
  return { status: 200, body: toApiRun(run) };
});

/** POST /research/{session_id}/messages { text } — 202 { message_id, session_id }. */
export const postResearchMessage = endpoint(OPS.postMessage, async ({ actor, params, body, now, wake }) => {
  const sessionId = idParam(params.session_id);
  const posted = await postMessage(actor, sessionId, body.text, { now });
  wake();
  return { status: 202, body: { message_id: posted.messageId, session_id: sessionId } };
});

/** DELETE /research/{session_id} — the session, its messages and its investigations are removed. */
export const deleteResearch = endpoint(OPS.deleteResearch, async ({ actor, params, now }) => {
  const sessionId = idParam(params.session_id);
  await deleteSession(actor, sessionId, { now });
  return { status: 200, body: { id: sessionId, deleted: true as const } };
});

/** POST /investigate { post_url, question? } — research one post on X: 202 { session_id, run_id, message_id }. */
export const investigatePost = endpoint(OPS.investigatePost, async ({ actor, body, client, now, wake }) => {
  const question = body.question?.trim() ? body.question : DEFAULT_INVESTIGATE_QUESTION;
  const started = await startResearch(actor, { question, postUrl: body.post_url, origin: originOf(client) }, { now });
  wake();
  return { status: 202, body: { session_id: started.sessionId, run_id: started.runId, message_id: started.messageId } };
});
