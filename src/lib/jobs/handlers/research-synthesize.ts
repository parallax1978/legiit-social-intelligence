import "server-only";
import { FatalError } from "@/lib/errors";
import type { JobHandler } from "@/lib/jobs/types";

/** Placeholder for "research.synthesize" jobs: the module that owns this job type replaces the body. */
export const handle: JobHandler<"research.synthesize"> = async () => {
  throw new FatalError("This job type is not available yet", { code: "handler_missing" });
};
