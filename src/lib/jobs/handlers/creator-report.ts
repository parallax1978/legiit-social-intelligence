import "server-only";
import { runCreatorReport } from "@/lib/creators/report";
import type { JobHandler } from "@/lib/jobs/types";

/** "creator.report": prepare one creator report (src/lib/creators/report.ts). Idempotent. */
export const handle: JobHandler<"creator.report"> = (payload, ctx) => runCreatorReport(payload.reportId, ctx);
