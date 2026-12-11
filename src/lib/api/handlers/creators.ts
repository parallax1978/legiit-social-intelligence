import "server-only";
import { revalidateTag } from "next/cache";
import { RANKINGS_TAG, creatorPageTag } from "@/components/creators/tags";
import { parseHandle } from "@/lib/creators/handles";
import { getPublicCreator } from "@/lib/creators/public";
import { getCreatorReport, requestCreatorReport } from "@/lib/creators/report";
import { ResearchError } from "@/lib/research/errors";
import { endpoint } from "../http";
import { toApiCreatorReport, toApiPublicCreator } from "../mappers";
import { OPS } from "../spec";

/** A report finished this recently may still be newer than the cached public page and rankings. */
const REFRESH_WINDOW_MS = 15 * 60_000;

/** POST /creators/reports { handle } — 202 { report_id, reused }. */
export const requestReport = endpoint(OPS.requestCreatorReport, async ({ actor, body, client, ip, now, wake }) => {
  const requested = await requestCreatorReport(actor, { handle: body.handle, via: client === "extension" ? "extension" : "api" }, { ip, now });
  if (!requested.reused) wake();
  return { status: 202, body: { report_id: requested.reportId, reused: requested.reused } };
});

/**
 * GET /creators/reports/{id} — the account's own report (or a report asked for without an account,
 * for 24 hours, like the app). Anything else answers 404.
 */
export const getReport = endpoint(OPS.getCreatorReport, async ({ actor, params, now }) => {
  const view = await getCreatorReport(actor, (params.id ?? "").trim().toLowerCase(), { now });
  if (!view) throw new ResearchError("not_found", "We couldn't find that report.");
  const completed = view.completedAt ? Date.parse(view.completedAt) : Number.NaN;
  if (view.status === "complete" && Number.isFinite(completed) && now.getTime() - completed < REFRESH_WINDOW_MS) {
    // The public creator page and the rankings may now show a newer grade (as the app's own status check does).
    try {
      revalidateTag(creatorPageTag(view.handle), "max");
      revalidateTag(RANKINGS_TAG, "max");
    } catch {
      // Outside a request (tests) there is no cache to refresh; the pages refresh on their own schedule.
    }
  }
  return { status: 200, body: toApiCreatorReport(view) };
});

/** GET /creators/{handle} — the latest public summary of a creator, when one exists. */
export const getCreator = endpoint(OPS.getCreator, async ({ params, now }) => {
  const handle = parseHandle(params.handle ?? "");
  const view = handle ? await getPublicCreator(handle, { now }) : null;
  if (!view) throw new ResearchError("not_found", "We don't have a public summary for that creator.");
  return { status: 200, body: toApiPublicCreator(view) };
});
