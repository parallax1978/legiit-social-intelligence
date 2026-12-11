import { describe, expect, it } from "vitest";
import { CONFIRM_LIMIT, FOLLOWER_LOOKUPS, runBudgets } from "@/lib/research/engine/collect";
import { DEFAULT_POLICY, PolicySchema } from "@/lib/settings/policy";

type RunArg = Parameters<typeof runBudgets>[0];
const run = (depthName: RunArg["depthName"], policy: unknown = null) => ({ id: "r", depthName, policy }) as unknown as RunArg;

describe("second checks and follower lookups follow the operator's settings", () => {
  it("uses the depth's settings when the run has no frozen copy", () => {
    const policy = PolicySchema.parse({ ...DEFAULT_POLICY, research: { ...DEFAULT_POLICY.research, standard: { ...DEFAULT_POLICY.research.standard, confirmReads: 3, followerLookups: 0 } } });
    expect(runBudgets(run("standard"), policy)).toEqual({ confirmReads: 3, followerLookups: 0 });
  });

  it("prefers the settings frozen into the run when it started", () => {
    const frozen = { depth: { ...DEFAULT_POLICY.research.deep, confirmReads: 5, followerLookups: 4 } };
    expect(runBudgets(run("deep", frozen), DEFAULT_POLICY)).toEqual({ confirmReads: 5, followerLookups: 4 });
  });

  it("falls back to the built-in values for runs frozen before the settings existed", () => {
    const old = { depth: { maxRounds: 3, firstRoundAngles: 3, refinementAngles: 2, maxTurnsPerSearch: 4, postsPerSearch: 15, baselineChecks: 5, metricChecks: 12 } };
    expect(runBudgets(run("quick", old), DEFAULT_POLICY)).toEqual({ confirmReads: CONFIRM_LIMIT.quick, followerLookups: FOLLOWER_LOOKUPS.quick });
  });

  it("ships defaults equal to the values validated live", () => {
    for (const depth of ["quick", "standard", "deep", "background"] as const) {
      expect(DEFAULT_POLICY.research[depth].confirmReads).toBe(CONFIRM_LIMIT[depth]);
      expect(DEFAULT_POLICY.research[depth].followerLookups).toBe(FOLLOWER_LOOKUPS[depth]);
    }
  });
});
