import { NextResponse } from "next/server";
import { getActor } from "@/lib/auth/actor";
import { logEvent } from "@/lib/events";
import { listDrafts } from "@/lib/research/content";
import { getSessionView } from "@/lib/research/sessions";
import { sessionActive, sessionSignature } from "@/components/research/signature";
import { isLiveStatus } from "@/components/research/wording";

/**
 * GET /api/app/research/[id] — how one of the signed-in customer's conversations is getting on,
 * for its page to follow live research without reloading: the progress lines of research still in
 * progress, whether anything is still being worked on (research, a follow-up answer, a draft), and
 * a fingerprint of everything else. When the fingerprint changes the page fetches a fresh render.
 *
 * Someone else's conversation reads as not found. Nothing here goes beyond what the page shows.
 */

const NO_STORE = { "Cache-Control": "private, no-store" };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Drafts read per check: more than a conversation shows at once. */
const DRAFTS_READ = 50;

function notFound(): NextResponse {
  return NextResponse.json({ error: { code: "not_found", message: "We couldn't find that research." } }, { status: 404, headers: NO_STORE });
}

export async function GET(_request: Request, ctx: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  try {
    const { id } = await ctx.params;
    const actor = await getActor();
    if (!actor) return NextResponse.json({ error: { code: "signed_out", message: "Sign in to see your research." } }, { status: 401, headers: NO_STORE });
    if (!UUID.test(id)) return notFound();
    const [view, drafts] = await Promise.all([getSessionView(actor, id), listDrafts(actor, { sessionId: id, limit: DRAFTS_READ })]);
    if (!view) return notFound();
    const runs = view.runs
      .filter((r) => isLiveStatus(r.status))
      .map((r) => ({
        id: r.id,
        status: r.status,
        phase: r.phase,
        round: r.round,
        progress: r.progress,
        startedAt: r.startedAt,
        createdAt: r.createdAt,
      }));
    return NextResponse.json(
      {
        id: view.id,
        active: sessionActive(view, drafts.items),
        signature: sessionSignature(view, drafts.items),
        runs,
      },
      { headers: NO_STORE },
    );
  } catch (err) {
    await logEvent("warn", "app.research", "Research status could not be read", { code: err instanceof Error ? err.name : "error" }, "research_status_failed");
    return NextResponse.json({ error: { code: "unavailable", message: "Research status is not available right now." } }, { status: 503, headers: NO_STORE });
  }
}
