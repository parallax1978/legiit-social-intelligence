import { describe, expect, it } from "vitest";
import { getPolicy } from "@/lib/settings/store";
import { svc } from "@/lib/supabase/service";

describe("local stack", () => {
  it("reaches the intel schema with the service client", async () => {
    const { data, error } = await svc().from("agents").select("key").order("sort");
    expect(error).toBeNull();
    expect((data ?? []).length).toBeGreaterThanOrEqual(12);
  });

  it("always yields a complete operator policy", async () => {
    const policy = await getPolicy({ fresh: true });
    expect(policy.sources.minRelevance).toBeGreaterThan(0);
    expect(policy.research.standard.maxRounds).toBeGreaterThanOrEqual(1);
  });
});
