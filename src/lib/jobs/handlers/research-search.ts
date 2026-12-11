import "server-only";
import { FatalError } from "@/lib/errors";
import type { JobHandler } from "@/lib/jobs/types";

/** Placeholder for "research.search" jobs: the module that owns this job type replaces the body. */
export const handle: JobHandler<"research.search"> = async () => {
  throw new FatalError("This job type is not available yet", { code: "handler_missing" });
};
