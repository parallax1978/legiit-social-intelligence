import "server-only";
import type { JobHandler } from "@/lib/jobs/types";
import { runContent } from "@/lib/research/content";

/**
 * "content.generate": write the drafts a customer asked for, from a conversation's latest report
 * or from a finding. A draft that is no longer pending is left alone.
 */
export const handle: JobHandler<"content.generate"> = async (payload, ctx) => {
  const now = new Date();
  return runContent(payload.draftId, ctx, now);
};
