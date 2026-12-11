import { NextResponse } from "next/server";
import { readDraft } from "@/app/(app)/today/research";
import { getActor } from "@/lib/auth/actor";
import { logEvent } from "@/lib/events";

/**
 * GET /api/app/today/drafts/[id] — whether one of the signed-in customer's drafts is ready, for
 * the draft page to notice when writing finishes. Only the status: the page loads the content
 * itself. Someone else's draft reads as not found.
 */

const NO_STORE = { "Cache-Control": "private, no-store" };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function notFound(): NextResponse {
  return NextResponse.json({ error: { code: "not_found", message: "That draft could not be found." } }, { status: 404, headers: NO_STORE });
}

export async function GET(_request: Request, ctx: RouteContext<"/api/app/today/drafts/[id]">): Promise<NextResponse> {
  try {
    const { id } = await ctx.params;
    const actor = await getActor();
    if (!actor) return NextResponse.json({ error: { code: "signed_out", message: "Sign in to see your drafts." } }, { status: 401, headers: NO_STORE });
    if (!UUID.test(id)) return notFound();
    const draft = await readDraft(actor, id);
    if (!draft) return notFound();
    return NextResponse.json({ id: draft.id, status: draft.status }, { headers: NO_STORE });
  } catch (err) {
    await logEvent("warn", "app.today", "Draft status could not be read", { code: err instanceof Error ? err.name : "error" }, "today_draft_status_failed");
    return NextResponse.json({ error: { code: "unavailable", message: "Draft status is not available right now." } }, { status: 503, headers: NO_STORE });
  }
}
