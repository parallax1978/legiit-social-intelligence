import "server-only";
import { writeBriefFor } from "@/lib/agents/briefing";
import type { JobHandler } from "@/lib/jobs/types";

/** "brief.generate": write one customer's daily brief. The result holds counts only. */
export const handle: JobHandler<"brief.generate"> = async (payload, ctx) => {
  const now = new Date();
  return writeBriefFor(payload.userId, payload.date, { policy: ctx.policy, now, jobId: ctx.job.id, signal: ctx.signal });
};
