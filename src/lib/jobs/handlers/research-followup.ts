import "server-only";
import type { JobHandler } from "@/lib/jobs/types";
import { runFollowUp } from "@/lib/research/followup";

/**
 * "research.followup": route a customer's follow-up message — answer it from the evidence already
 * gathered, start new research in the same conversation, or write content. A message that is no
 * longer waiting for a reply is left alone.
 */
export const handle: JobHandler<"research.followup"> = async (payload, ctx) => {
  const now = new Date();
  return runFollowUp(payload.messageId, ctx, now);
};
