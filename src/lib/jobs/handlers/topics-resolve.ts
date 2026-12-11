import "server-only";
import { resolveOnboarding } from "@/lib/agents/onboarding";
import type { JobHandler } from "@/lib/jobs/types";
import { svc } from "@/lib/supabase/service";

/** "topics.resolve": turn what a customer said they care about into topics they follow. The result holds counts only. */
export const handle: JobHandler<"topics.resolve"> = async (payload, ctx) => {
  const now = new Date();
  const result = await resolveOnboarding(payload.userId, payload.text, { policy: ctx.policy, now, jobId: ctx.job.id, signal: ctx.signal, isLastAttempt: ctx.isLastAttempt, source: payload.source ?? "onboarding" });
  // The customer's words are kept on their own profile; once this job has an outcome its copy in
  // the job row is not needed. Best effort: housekeeping blanks any copy left behind.
  try {
    await svc().from("jobs").update({ payload: { userId: payload.userId, text: "", source: payload.source ?? "onboarding" } }).eq("id", ctx.job.id).eq("status", "running");
  } catch {
    // Not fatal: the outcome is already stored on the profile.
  }
  return result;
};
