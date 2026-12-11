import "server-only";
import { createDraft, getDraft, listDrafts } from "@/lib/research/content";
import { ResearchError } from "@/lib/research/errors";
import { endpoint } from "../http";
import { toApiDraft } from "../mappers";
import { OPS } from "../spec";

/** POST /drafts — 202 { draft_id }; poll GET /drafts/{id}. */
export const createDraftHandler = endpoint(OPS.createDraft, async ({ actor, body, client, now, wake }) => {
  const created = await createDraft(
    actor,
    {
      kind: body.kind,
      platform: body.platform,
      request: body.instructions ?? "",
      count: body.count,
      sessionId: body.session_id?.trim().toLowerCase(),
      findingId: body.finding_id?.trim().toLowerCase(),
      // Drafts from a finding are recorded as coming from here (a conversation's own origin wins).
      origin: client === "extension" ? "extension" : "api",
    },
    { now },
  );
  wake();
  return { status: 202, body: { draft_id: created.draftId } };
});

/** GET /drafts — the account's drafts, newest first. */
export const listDraftsHandler = endpoint(OPS.listDrafts, async ({ actor, query }) => {
  const page = await listDrafts(actor, { limit: query.limit, cursor: query.cursor ?? null, sessionId: query.session_id?.trim().toLowerCase() });
  return { status: 200, body: { data: page.items.map(toApiDraft), next_cursor: page.nextCursor } };
});

/** GET /drafts/{id} — one draft. */
export const getDraftHandler = endpoint(OPS.getDraft, async ({ actor, params }) => {
  const draft = await getDraft(actor, (params.id ?? "").trim().toLowerCase());
  if (!draft) throw new ResearchError("not_found", "We couldn't find that draft.");
  return { status: 200, body: toApiDraft(draft) };
});
