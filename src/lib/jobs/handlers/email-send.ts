import "server-only";
import { sendNotification } from "@/lib/agents/notify";
import type { JobHandler } from "@/lib/jobs/types";

/** "email.send": research finished, digests and content alerts (src/lib/agents/notify.ts). */
export const handle: JobHandler<"email.send"> = async (payload, ctx) => {
  const now = new Date();
  return sendNotification(payload, { policy: ctx.policy, now });
};
