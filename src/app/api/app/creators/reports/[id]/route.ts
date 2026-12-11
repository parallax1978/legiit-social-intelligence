import { revalidateTag } from "next/cache";
import { NextResponse, type NextRequest } from "next/server";
import { RANKINGS_TAG, creatorPageTag } from "@/components/creators/tags";
import { getActor } from "@/lib/auth/actor";
import { getCreatorReport } from "@/lib/creators/report";
import { describeError } from "@/lib/errors";
import { logEvent } from "@/lib/events";

/**
 * GET /api/app/creators/reports/:id — the status of one creator report, for the page that waits
 * for it. Only the customer who asked for the report (or, for a report requested without an
 * account, anyone holding its id for 24 hours) gets an answer; everything else is 404, exactly like
 * an id that does not exist.
 *
 * 200 { id, handle, status, stage, error, completedAt } | 404 { error: "not_found" } | 500 { error }
 */
const NO_STORE = { "Cache-Control": "no-store" } as const;

export async function GET(_request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  // Reads the session cookie: this keeps the handler per request.
  const actor = await getActor();
  try {
    const view = await getCreatorReport(actor, id);
    if (!view) return NextResponse.json({ error: "not_found" }, { status: 404, headers: NO_STORE });
    if (view.status === "complete") {
      // The public page and the rankings may now show a newer grade.
      revalidateTag(creatorPageTag(view.handle), "max");
      revalidateTag(RANKINGS_TAG, "max");
    }
    return NextResponse.json(
      { id: view.id, handle: view.handle, status: view.status, stage: view.stage, error: view.error, completedAt: view.completedAt },
      { headers: NO_STORE },
    );
  } catch (err) {
    await logEvent("error", "creators.pages", "A creator report status could not be read", { error: describeError(err) }, "creator_status_failed");
    return NextResponse.json({ error: "unavailable", message: "We couldn't check on this report just now." }, { status: 500, headers: NO_STORE });
  }
}
