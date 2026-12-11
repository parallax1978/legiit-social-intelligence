import "server-only";
import { getTopic } from "@/lib/corpus/topics";
import { FatalError } from "@/lib/errors";
import { getPolicy } from "@/lib/settings/store";
import { svc, unwrapRows } from "@/lib/supabase/service";
import { enqueueRunJob, runJobKey } from "./dispatch";
import { createRun, loadRun } from "./runs";

/**
 * Background research on one topic ("a sweep") is an ordinary research run with a mission:
 * same planner, same searches, same relevance judgement, same qualification engine as customer
 * research. Only what happens after collection differs — a mission run hands its evidence to the
 * background lenses instead of writing a report.
 */

export type StartMissionInput = {
  topicId: string;
  /** Lens agents this sweep collects for (keys of intel.agents with category 'lens'). */
  lenses: string[];
  reason: "scheduled" | "onboarding" | "manual";
};

export type StartMissionResult = {
  runId: string;
  /** False when a sweep of this topic was already in progress and was reused. */
  started: boolean;
};

/** The neutral question a sweep investigates. Never contains customer wording. */
export function missionQuestion(topicName: string): string {
  return `What is working, emerging and being discussed about ${topicName} on X right now?`;
}

/**
 * Start background research on a topic, or return the sweep already running for it.
 * Safe to call twice: only one live sweep exists per topic.
 */
export async function startMissionRun(input: StartMissionInput): Promise<StartMissionResult> {
  const topic = await getTopic(input.topicId);
  if (!topic) throw new FatalError("This topic does not exist", { code: "topic_not_found" });
  if (topic.status === "paused" || topic.status === "merged") {
    throw new FatalError("This topic is not being researched", { code: "topic_unavailable" });
  }
  const lenses = [...new Set(input.lenses.map((l) => l.trim()).filter(Boolean))];
  if (lenses.length === 0) throw new FatalError("A sweep needs at least one lens", { code: "no_lenses" });

  const live = unwrapRows(
    await svc()
      .from("research_runs")
      .select("id")
      .eq("origin", "agent")
      .eq("topic_id", topic.id)
      .in("status", ["queued", "running"])
      .order("created_at", { ascending: true })
      .limit(1),
    "look for a sweep in progress",
  );
  if (live.length > 0) return { runId: live[0].id, started: false };

  const policy = await getPolicy();
  const runId = await createRun({
    sessionId: null,
    userId: null,
    origin: "agent",
    question: missionQuestion(topic.name),
    depthName: "background",
    policy,
    mission: { topic_id: topic.id, lenses, reason: input.reason },
    topicId: topic.id,
    notifyOnComplete: false,
  });
  const run = await loadRun(runId);
  if (!run) throw new FatalError("The sweep could not be started", { code: "run_missing" });
  await enqueueRunJob(run, "research.plan", { runId }, { dedupeKey: runJobKey.plan(runId) });
  return { runId, started: true };
}
