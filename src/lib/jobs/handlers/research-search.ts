import "server-only";
import type { JobHandler } from "@/lib/jobs/types";
import { runSearch } from "@/lib/research/engine/search";
import { claimSearch, heartbeat, loadRun, loadSearch } from "@/lib/research/runs";

/** "research.search": one search angle of the run's current round. */
export const handle: JobHandler<"research.search"> = async (payload, ctx) => {
  const now = new Date();
  const run = await loadRun(payload.runId);
  if (!run) return { skipped: "not_found" };
  if (run.status !== "running") return { skipped: "not_running" };
  if (run.phase !== "searching") return { skipped: "not_searching" };
  const search = await loadSearch(payload.searchId);
  if (!search || search.runId !== run.id) return { skipped: "unknown_search" };
  if (search.round !== run.round) return { skipped: "other_round" };
  if (!(await claimSearch(search.id))) return { skipped: "settled" };
  await heartbeat(run.id);
  return runSearch(run, search, ctx, now);
};
