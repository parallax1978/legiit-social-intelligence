/**
 * Small shared shapes of the research engine that are stored as JSON:
 * the policy snapshot a run was started with, the strategy memory it keeps between rounds,
 * and the rolling memory of a conversation.
 *
 * Pure: no I/O.
 */
import { z } from "zod";
import { DepthSchema, PolicySchema, depthFor, type Policy } from "@/lib/settings/policy";
import { BriefSchema } from "./types";

export type DepthName = "quick" | "standard" | "deep" | "background";

/* ------------------------------------------------------------------------------------------------
 * Policy snapshot
 * ---------------------------------------------------------------------------------------------- */

/**
 * The operator settings that shape ONE run, frozen when the run starts so that a change in the
 * admin console never alters research that is already under way.
 *
 * Qualification rules are deliberately NOT part of the snapshot: how a post is classed must be
 * the same for every run at any moment (one qualification engine), so those always come from
 * the live policy.
 */
export const RunPolicySchema = z.object({
  depthName: z.enum(["quick", "standard", "deep", "background"]),
  depth: DepthSchema,
  models: PolicySchema.shape.models,
  sources: PolicySchema.shape.sources,
  collection: PolicySchema.shape.collection,
  cache: PolicySchema.shape.cache,
});
export type RunPolicy = z.infer<typeof RunPolicySchema>;

export function snapshotPolicy(policy: Policy, depthName: DepthName): RunPolicy {
  return {
    depthName,
    depth: depthFor(policy, depthName),
    models: policy.models,
    sources: policy.sources,
    collection: policy.collection,
    cache: policy.cache,
  };
}

/** The live policy with a run's frozen settings laid over it. */
export function effectivePolicy(live: Policy, snapshot: RunPolicy | null): Policy {
  if (!snapshot) return live;
  return {
    ...live,
    models: snapshot.models,
    sources: snapshot.sources,
    collection: snapshot.collection,
    cache: snapshot.cache,
  };
}

/* ------------------------------------------------------------------------------------------------
 * Strategy memory (research_runs.strategy)
 * ---------------------------------------------------------------------------------------------- */

export const StrategySchema = z.object({
  /** What the strategist concluded before each refinement round, oldest first. Shown to the customer. */
  diagnoses: z.array(z.object({ round: z.number().int(), text: z.string() })).default([]),
  /** Proven examples added by each completed round, oldest first. */
  provenByRound: z.array(z.number()).default([]),
  /** On-topic posts added by each completed round, oldest first. */
  relevantByRound: z.array(z.number()).default([]),
  /** Baseline checks this run has started so far. */
  baselinesUsed: z.number().int().default(0),
  /**
   * Library ids of posts this run has already read again to obtain numbers the search did not show
   * (successful or not), so that a retry or a later round never pays for the same post twice.
   * Its length is counted against `depth.metricChecks`.
   */
  measured: z.array(z.string()).max(400).default([]),
  /** Why the run stopped searching, when it stopped before its targets were met. */
  stopReason: z.string().nullable().default(null),
  /** post_investigation: the post the customer asked about. */
  investigation: z
    .object({
      platformPostId: z.string().nullable(),
      postId: z.string().nullable(),
      creatorId: z.string().nullable(),
    })
    .nullable()
    .default(null),
  /** The decision of the latest evaluation: machine-readable reasons and plain-language gaps. */
  lastDecision: z
    .object({
      action: z.enum(["verify", "refine", "synthesize"]),
      sufficient: z.boolean(),
      reasons: z.array(z.string()),
      gaps: z.array(z.string()),
    })
    .nullable()
    .default(null),
});
export type Strategy = z.infer<typeof StrategySchema>;

export function emptyStrategy(): Strategy {
  return StrategySchema.parse({});
}

/* ------------------------------------------------------------------------------------------------
 * Mission (background research)
 * ---------------------------------------------------------------------------------------------- */

export const MissionSchema = z.object({
  topic_id: z.string(),
  lenses: z.array(z.string()),
  reason: z.enum(["scheduled", "onboarding", "manual"]),
});
export type Mission = z.infer<typeof MissionSchema>;

/* ------------------------------------------------------------------------------------------------
 * Conversation memory (research_sessions.context)
 * ---------------------------------------------------------------------------------------------- */

export const SessionContextSchema = z.object({
  /** The brief of the latest investigation in this conversation. */
  brief: BriefSchema.nullable().default(null),
  /** A short digest of what the conversation has established so far. */
  summary: z.string().default(""),
  /** The evidence the conversation can refer to (the latest report's posts). */
  evidence_index: z
    .array(
      z.object({
        alias: z.string(),
        post_id: z.string(),
        handle: z.string(),
        classification: z.string(),
        /** A few words on what the post says. */
        gist: z.string(),
      }),
    )
    .max(80)
    .default([]),
  /** The run whose report the evidence index points at. */
  last_run_id: z.string().nullable().default(null),
});
export type SessionContext = z.infer<typeof SessionContextSchema>;

export function emptySessionContext(): SessionContext {
  return SessionContextSchema.parse({});
}
