import "server-only";
import { normaliseLenses } from "@/lib/agents/lens-map";
import { activeLensKeys } from "@/lib/agents/requests";
import { getTopic } from "@/lib/corpus";
import { FatalError } from "@/lib/errors";
import type { JobHandler } from "@/lib/jobs/types";
import { startMissionRun } from "@/lib/research/mission";

/**
 * "sweep.start": begin background research on one topic. The request was planned earlier, so
 * everything is checked again now: the topic must still be researchable (active, or a candidate
 * someone follows) and only lenses that are switched on right now take part. A topic that no
 * longer qualifies is skipped, not an error.
 */

const NOT_RESEARCHABLE = new Set(["topic_not_found", "topic_unavailable", "no_lenses"]);

export const handle: JobHandler<"sweep.start"> = async (payload) => {
  const topic = await getTopic(payload.topicId);
  if (!topic) return { skipped: "topic_not_found" };
  const researchable = topic.status === "active" || (topic.status === "candidate" && topic.followerCount > 0);
  if (!researchable) return { skipped: `topic_${topic.status}` };

  const active = new Set(await activeLensKeys());
  const lenses = normaliseLenses(payload.lenses).filter((lens) => active.has(lens));
  if (lenses.length === 0) return { skipped: "no_lenses" };

  try {
    const { runId, started } = await startMissionRun({ topicId: topic.id, lenses, reason: payload.reason });
    return { runId, started, lenses };
  } catch (err) {
    if (err instanceof FatalError && NOT_RESEARCHABLE.has(err.code)) return { skipped: err.code };
    throw err;
  }
};
