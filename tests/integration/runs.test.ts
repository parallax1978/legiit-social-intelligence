import { afterAll, describe, expect, it } from "vitest";
import { svc } from "@/lib/supabase/service";
import { DEFAULT_POLICY } from "@/lib/settings/policy";
import {
  addRunCreators,
  attachPosts,
  baselinesSettled,
  beginRun,
  cancelRunRow,
  claimSearch,
  createRun,
  failRun,
  finishRun,
  insertSearches,
  loadRun,
  loadRunCreators,
  loadRunPosts,
  loadSearches,
  recordProgress,
  roundSettled,
  saveRunPosts,
  settleRunCreator,
  settleSearch,
  transition,
} from "@/lib/research/runs";
import type { Angle } from "@/lib/research/types";

const suffix = Math.random().toString(36).slice(2, 10);
const runIds: string[] = [];
const creatorIds: string[] = [];

function angle(key: string): Angle {
  return {
    key,
    purpose: `Test angle ${key}`,
    intent: "top_content",
    instructions: "Find strong posts.",
    queries: ["test query"],
    from_date: null,
    to_date: null,
    allow_handles: [],
    exclude_handles: [],
    lens: null,
  };
}

async function newRun(): Promise<string> {
  const id = await createRun({
    sessionId: null,
    userId: null,
    origin: "agent",
    question: `Integration test run ${suffix}`,
    depthName: "background",
    policy: DEFAULT_POLICY,
  });
  runIds.push(id);
  return id;
}

/** A valid X post id whose decoded time is `msAgo` before now. */
function snowflake(msAgo: number, low: number): string {
  const ms = BigInt(Date.now() - msAgo) - BigInt("1288834974657");
  return ((ms << BigInt(22)) + BigInt(low)).toString();
}

afterAll(async () => {
  if (runIds.length) await svc().from("research_runs").delete().in("id", runIds);
  if (creatorIds.length) await svc().from("creators").delete().in("id", creatorIds);
});

describe("research run storage", () => {
  it("creates a queued run with a frozen policy snapshot", async () => {
    const id = await newRun();
    const run = await loadRun(id);
    expect(run).not.toBeNull();
    expect(run?.status).toBe("queued");
    expect(run?.phase).toBe("planning");
    expect(run?.depthName).toBe("background");
    expect(run?.policy?.depth).toEqual(DEFAULT_POLICY.research.background);
    expect(run?.policy?.sources.minRelevance).toBe(DEFAULT_POLICY.sources.minRelevance);
    expect(run?.stats.searches).toBe(0);
    expect(run?.costUsd).toBe(0);
  });

  it("starts a run exactly once", async () => {
    const id = await newRun();
    const results = await Promise.all([beginRun(id), beginRun(id), beginRun(id)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect((await loadRun(id))?.status).toBe("running");
  });

  it("lets exactly one caller win a phase change", async () => {
    const id = await newRun();
    await beginRun(id);
    const results = await Promise.all(
      [1, 2, 3, 4].map(() => transition(id, { phases: ["planning"], round: 0 }, { phase: "searching", round: 1 })),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    const run = await loadRun(id);
    expect(run?.phase).toBe("searching");
    expect(run?.round).toBe(1);
    // wrong round or phase: refused
    expect(await transition(id, { phases: ["searching"], round: 2 }, { phase: "evaluating" })).toBe(false);
    expect(await transition(id, { phases: ["writing"] }, { phase: "done" })).toBe(false);
  });

  it("never loses totals when several jobs report at the same moment", async () => {
    const id = await newRun();
    await beginRun(id);
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        recordProgress(id, {
          costUsd: 0.01,
          add: { searches: 1, posts_seen: 5 },
          step: { key: `angle-${i % 4}`, label: `Angle ${i % 4}`, status: i % 2 ? "done" : "active", detail: `call ${i}` },
        }),
      ),
    );
    await recordProgress(id, { set: { breakouts: 3, proven: 7 } });
    const run = await loadRun(id);
    expect(run?.stats.searches).toBe(20);
    expect(run?.stats.posts_seen).toBe(100);
    expect(run?.stats.breakouts).toBe(3);
    expect(run?.stats.proven).toBe(7);
    expect(run?.costUsd).toBeCloseTo(0.2, 6);
    // one line per key, first-seen order kept
    expect(run?.progress.map((p) => p.key).sort()).toEqual(["angle-0", "angle-1", "angle-2", "angle-3"]);
    expect(run?.heartbeatAt).not.toBeNull();
  });

  it("tracks search angles to completion", async () => {
    const id = await newRun();
    const searches = await insertSearches(id, 1, [
      { angle: angle("one") },
      { angle: angle("two") },
      { angle: angle("three"), status: "reused", candidates: 4 },
    ]);
    expect(searches).toHaveLength(3);
    expect(await roundSettled(id, 1)).toBe(false);

    const [one, two] = searches;
    expect(await claimSearch(one.id)).toBe(true);
    await settleSearch(one.id, {
      status: "done",
      candidates: 9,
      newPosts: 6,
      notes: "found several",
      leads: { next_queries: ["q"], related_topics: ["t"], creators: ["c"] },
    });
    expect(await claimSearch(one.id)).toBe(false); // already settled: a repeated job must not search again
    await settleSearch(two.id, { status: "failed", error: "timeout" });
    expect(await roundSettled(id, 1)).toBe(true);

    const loaded = await loadSearches(id, 1);
    expect(loaded.find((s) => s.id === one.id)?.leads?.next_queries).toEqual(["q"]);
    expect(loaded.find((s) => s.id === two.id)?.status).toBe("failed");
    expect(loaded.find((s) => s.angle.key === "three")?.status).toBe("reused");
  });

  it("attaches evidence once and keeps judgements", async () => {
    const id = await newRun();
    const handle = `it_${suffix}`.slice(0, 15);
    const creator = await svc().from("creators").insert({ handle }).select("id").single();
    expect(creator.error).toBeNull();
    const creatorId = creator.data!.id;
    creatorIds.push(creatorId);

    const posts = await svc()
      .from("posts")
      .insert(
        [1, 2, 3].map((n) => {
          const pid = snowflake(n * 3_600_000, n);
          return {
            platform_post_id: pid,
            creator_id: creatorId,
            url: `https://x.com/${handle}/status/${pid}`,
            text: `integration test post ${n}`,
            posted_at: new Date(Date.now() - n * 3_600_000).toISOString(),
          };
        }),
      )
      .select("id");
    expect(posts.error).toBeNull();
    const postIds = posts.data!.map((p) => p.id);

    expect(await attachPosts(id, postIds.map((postId) => ({ postId, source: "live" as const, round: 1 })))).toBe(3);
    // attaching again (for example from the library in a later round) changes nothing
    expect(await attachPosts(id, postIds.map((postId) => ({ postId, source: "library" as const, round: 2 })))).toBe(0);

    const loaded = await loadRunPosts(id);
    expect(loaded).toHaveLength(3);
    expect(loaded.every((p) => p.source === "live" && p.round === 1 && p.relevance === null)).toBe(true);

    await saveRunPosts([
      { ...loaded[0], relevance: 0.9, relevanceReason: "squarely on topic", classification: "high_performer", role: "example", alias: "P1", rank: 1 },
      { ...loaded[1], relevance: 0.2, role: "rejected", rejectReason: "off_topic" },
    ]);
    const after = await loadRunPosts(id);
    const first = after.find((p) => p.postId === loaded[0].postId);
    expect(first?.relevance).toBe(0.9);
    expect(first?.classification).toBe("high_performer");
    expect(first?.alias).toBe("P1");
    expect(after.find((p) => p.postId === loaded[1].postId)?.role).toBe("rejected");
    expect(after.find((p) => p.postId === loaded[2].postId)?.relevance).toBeNull();

    expect(await addRunCreators(id, [creatorId, creatorId])).toEqual([creatorId]);
    expect(await addRunCreators(id, [creatorId])).toEqual([]);
    expect(await baselinesSettled(id)).toBe(false);
    await settleRunCreator(id, creatorId, { status: "done" });
    expect(await baselinesSettled(id)).toBe(true);
    expect((await loadRunCreators(id))[0].baselineStatus).toBe("done");
  });

  it("finishes, fails and cancels a run only once", async () => {
    const a = await newRun();
    await beginRun(a);
    const quality = { sufficient: false, reasons: ["round_limit"], limitations: ["Few proven examples."] };
    expect(await finishRun(a, { status: "partial", report: null, quality })).toBe(true);
    expect(await finishRun(a, { status: "complete", report: null, quality })).toBe(false);
    expect(await failRun(a, { code: "x", message: "y" })).toBe(false);
    expect(await cancelRunRow(a)).toBe(false);
    const done = await loadRun(a);
    expect(done?.status).toBe("partial");
    expect(done?.phase).toBe("done");
    expect(done?.quality?.limitations).toEqual(["Few proven examples."]);

    const b = await newRun();
    expect(await failRun(b, { code: "provider_unavailable", message: "We could not reach the research service." })).toBe(true);
    expect((await loadRun(b))?.error?.code).toBe("provider_unavailable");

    const c = await newRun();
    await beginRun(c);
    expect(await cancelRunRow(c)).toBe(true);
    // a cancelled run refuses every further change
    expect(await transition(c, { phases: ["planning"] }, { phase: "searching", round: 1 })).toBe(false);
    expect(await finishRun(c, { status: "complete", report: null, quality })).toBe(false);
  });
});
