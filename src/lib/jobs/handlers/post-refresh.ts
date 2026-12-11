import "server-only";
import { refreshPosts } from "@/lib/agents/refresh";
import type { JobHandler } from "@/lib/jobs/types";

/** "post.refresh": read specific library posts again so growth is measured from real observations. */
export const handle: JobHandler<"post.refresh"> = async (payload, ctx) => {
  const now = new Date();
  return refreshPosts(payload.postIds, { policy: ctx.policy, now, jobId: ctx.job.id, signal: ctx.signal });
};
