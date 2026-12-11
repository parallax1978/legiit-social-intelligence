/**
 * Pure rules of the system agents: refresh prioritisation, the explorer's ordering and budget,
 * brief enforcement and repetition, digest/alert eligibility, the onboarding text gate and the
 * housekeeping day gate. No database, no provider.
 */
import { describe, expect, it } from "vitest";
import { enforceBrief, selectBriefFindings, type AliasedFinding } from "@/lib/agents/briefing";
import { composeDigest } from "@/lib/agents/notify";
import { acceptableTopics, mergeFocus, onboardingTextGate } from "@/lib/agents/onboarding";
import { candidateIdentity, keepRequestedCandidates } from "@/lib/agents/refresh";
import { alertCandidates, alertSlotsLeft, alertsSince, digestDue, digestPass, readDigestDay } from "@/lib/agents/system/digests";
import { grantable, inheritedDemand, nameAllowed, rankDiscovered, readBudget } from "@/lib/agents/system/explorer";
import { dailyDue, readDaily } from "@/lib/agents/system/housekeeping";
import { pauseReason } from "@/lib/agents/system";
import { prioritiseRefresh, refreshChunks, refreshJobKey, refreshTier, type RefreshCandidate } from "@/lib/agents/system/refresher";
import type { Finding, FindingKind } from "@/lib/feed/types";
import type { EvidenceItem } from "@/lib/research/types";
import type { BriefDraft } from "@/lib/xai";

const NOW = new Date("2026-12-09T15:30:00.000Z"); // a Wednesday
const HOUR = 3_600_000;

/* ------------------------------------------------------------------------------------------------
 * Refresher
 * ---------------------------------------------------------------------------------------------- */

function post(id: string, over: Partial<RefreshCandidate> = {}): RefreshCandidate {
  return {
    id,
    creatorId: `creator-${id}`,
    postedAt: new Date(NOW.getTime() - 80 * HOUR),
    classification: "high_performer",
    score: 50,
    observedAt: new Date(NOW.getTime() - 5 * HOUR),
    observationCount: 2,
    ...over,
  };
}

describe("refresh prioritisation", () => {
  const none = { savedPostIds: new Set<string>(), watchedCreatorIds: new Set<string>() };

  it("orders saved → young emerging → young proven seen once → watched creators → the rest", () => {
    const candidates = [
      post("rest", { score: 99 }),
      post("watched", { creatorId: "w1", score: 10 }),
      post("proven", { classification: "verified_outlier", postedAt: new Date(NOW.getTime() - 60 * HOUR), observationCount: 1, score: 20 }),
      post("emerging", { classification: "emerging", postedAt: new Date(NOW.getTime() - 30 * HOUR), score: 5 }),
      post("saved", { score: 1 }),
    ];
    const ordered = prioritiseRefresh(candidates, { savedPostIds: new Set(["saved"]), watchedCreatorIds: new Set(["w1"]) }, NOW, 10);
    expect(ordered.map((p) => p.id)).toEqual(["saved", "emerging", "proven", "watched", "rest"]);
  });

  it("never reads a Low reach or unclassified post, nor one already queued", () => {
    const candidates = [post("low", { classification: "unqualified" }), post("none", { classification: null }), post("queued"), post("ok")];
    const ordered = prioritiseRefresh(candidates, { ...none, queuedPostIds: new Set(["queued"]) }, NOW, 10);
    expect(ordered.map((p) => p.id)).toEqual(["ok"]);
  });

  it("keeps the age limits: an Emerging post of 48 hours or a proven post seen twice is not urgent", () => {
    expect(refreshTier(post("e", { classification: "emerging", postedAt: new Date(NOW.getTime() - 48 * HOUR) }), none, NOW)).toBe(5);
    expect(refreshTier(post("p", { classification: "high_performer", postedAt: new Date(NOW.getTime() - 10 * HOUR), observationCount: 2 }), none, NOW)).toBe(5);
    expect(refreshTier(post("p", { classification: "high_performer", postedAt: new Date(NOW.getTime() - 10 * HOUR), observationCount: 1 }), none, NOW)).toBe(3);
  });

  it("within a tier: higher score first, then the longest unobserved; and it keeps only the limit", () => {
    const candidates = [
      post("b", { score: 70, observedAt: new Date(NOW.getTime() - 4 * HOUR) }),
      post("a", { score: 70, observedAt: new Date(NOW.getTime() - 9 * HOUR) }),
      post("c", { score: 90 }),
      post("d", { score: null }),
    ];
    expect(prioritiseRefresh(candidates, none, NOW, 3).map((p) => p.id)).toEqual(["c", "a", "b"]);
    expect(prioritiseRefresh(candidates, none, NOW, 0)).toEqual([]);
  });

  it("splits jobs into one provider request each and keys them by first id, count and UTC hour", () => {
    expect(refreshChunks(["1", "2", "3", "4", "5", "6"], 4)).toEqual([["1", "2", "3", "4"], ["5", "6"]]);
    expect(refreshJobKey(["abc", "def"], NOW)).toBe("refresh:abc:2:2026-12-09T15");
  });

  it("stores only the requested posts, by the author on record", () => {
    const expected = new Map([
      ["1990000000000000001", "alice"],
      ["1990000000000000002", "bob"],
    ]);
    const kept = keepRequestedCandidates(
      [
        { url: "https://x.com/Alice/status/1990000000000000001", handle: "Alice" },
        { url: "https://x.com/mallory/status/1990000000000000002", handle: "mallory" },
        { url: "https://x.com/carol/status/1990000000000000003", handle: "carol" },
        { id: "1990000000000000001", handle: "alice" },
      ],
      expected,
    );
    expect(kept.kept).toHaveLength(1);
    expect(kept.mismatched).toBe(1);
    expect(kept.foreign).toBe(2);
    expect(candidateIdentity({ url: "https://x.com/i/status/1990000000000000005" })).toEqual({ id: "1990000000000000005", handle: null });
  });
});

/* ------------------------------------------------------------------------------------------------
 * Explorer
 * ---------------------------------------------------------------------------------------------- */

describe("topic explorer", () => {
  it("ranks discovered candidates by linking topics, then their demand; unlinked ones are left out", () => {
    const ranked = rankDiscovered(
      [
        { id: "a", name: "Alpha", demand: 0 },
        { id: "b", name: "Beta", demand: 0 },
        { id: "c", name: "Gamma", demand: 5 },
        { id: "d", name: "Delta", demand: 9 },
      ],
      [
        { from: "p1", to: "a" },
        { from: "p2", to: "a" },
        { from: "p3", to: "b" },
        { from: "c", to: "p1" }, // links count in either direction
        { from: "x", to: "d" }, // x is not an active topic
      ],
      [
        { id: "p1", demand: 2 },
        { id: "p2", demand: 1 },
        { id: "p3", demand: 10 },
      ],
    );
    expect(ranked.map((r) => r.id)).toEqual(["a", "b", "c"]);
    expect(ranked[0]).toMatchObject({ linkingTopics: 2, parentDemand: 3, strongestParent: 2 });
  });

  it("gives a discovered topic enough demand to be swept, never less than it had", () => {
    expect(inheritedDemand(0, 10, 1)).toBe(3);
    expect(inheritedDemand(0, 1, 1)).toBe(1);
    expect(inheritedDemand(7, 10, 1)).toBe(7);
  });

  it("counts the daily budget per UTC day and never grants beyond it", () => {
    expect(readBudget({ date: "2026-12-09", used: 4 }, "2026-12-09")).toEqual({ date: "2026-12-09", used: 4 });
    expect(readBudget({ date: "2026-12-08", used: 15 }, "2026-12-09").used).toBe(0);
    expect(readBudget("garbage", "2026-12-09").used).toBe(0);
    expect(grantable(15, { date: "2026-12-09", used: 13 }, 5)).toBe(2);
    expect(grantable(15, { date: "2026-12-09", used: 15 }, 5)).toBe(0);
    expect(grantable(0, { date: "2026-12-09", used: 0 }, 5)).toBe(0);
    expect(grantable(15, { date: "2026-12-09", used: 0 }, 3)).toBe(3);
  });

  it("refuses names with a handle, a link or an email address", () => {
    expect(nameAllowed("Technical SEO")).toBe(true);
    expect(nameAllowed("Growth with @someone")).toBe(false);
    expect(nameAllowed("tips from example.com")).toBe(false);
    expect(nameAllowed("write to me@example.com")).toBe(false);
    expect(nameAllowed("")).toBe(false);
  });
});

/* ------------------------------------------------------------------------------------------------
 * Briefs
 * ---------------------------------------------------------------------------------------------- */

function evidence(text: string, over: Partial<EvidenceItem> = {}): EvidenceItem {
  return {
    alias: "P1",
    post_id: "00000000-0000-4000-8000-000000000001",
    platform: "x",
    platform_post_id: "1990000000000000001",
    url: "https://x.com/someone/status/1990000000000000001",
    handle: "someone",
    display_name: null,
    followers: 8200,
    text,
    post_type: "original",
    media_type: "none",
    posted_at: "2026-12-01T10:00:00.000Z",
    observed_at: "2026-12-08T10:00:00.000Z",
    metrics: { views: 412_300, likes: 3_840, replies: 212, reposts: 610, quotes: 44, bookmarks: 2_950 },
    classification: "verified_outlier",
    score: 91,
    performance: "Well above this creator's usual results.",
    facts: {
      age_hours: 100,
      engagement_rate: 0.0186,
      follower_reach: 50.3,
      baseline_median_views: 13_300,
      baseline_sample: 14,
      baseline_reliability: "reliable",
      outlier_ratio: 31,
      niche_percentile: 0.97,
      observed_velocity: null,
      observation_count: 2,
    },
    flags: { typical_for_account: false, large_account_unverified: false, still_growing: false, exceptional: true, small_account: false, views_unavailable: false, weak_engagement: false },
    relevance: 0.9,
    role: "example",
    analysis: null,
    evidence_kind: "corroborated",
    ...over,
  };
}

const EVIDENCE_TEXT = "I audited 37 sites this year and the single pattern that quietly cost them most of their organic traffic was internal linking";

function finding(id: string, kind: FindingKind = "pattern", over: Partial<Finding> = {}): Finding {
  return {
    id,
    kind,
    topic: { id: "t1", slug: "technical-seo", name: "Technical SEO" },
    title: `Finding ${id}`,
    summary: `What finding ${id} says.`,
    body: { kind: "pattern", pattern_kind: "hook", observed: "o", interpretation: "i", evidence: [evidence(EVIDENCE_TEXT)] },
    evidenceLevel: "demonstrated",
    independentCreators: 3,
    evidenceCount: 3,
    score: 80,
    firstSeenAt: "2026-12-08T10:00:00.000Z",
    lastConfirmedAt: "2026-12-09T09:00:00.000Z",
    ...over,
  };
}

describe("brief: which findings may be used", () => {
  const previousAt = new Date("2026-12-08T12:00:00.000Z");

  it("marks findings first seen after the previous brief as new; everything is new without one", () => {
    const fresh = finding("f-new", "pattern", { firstSeenAt: "2026-12-09T08:00:00.000Z" });
    const old = finding("f-old", "pattern", { firstSeenAt: "2026-12-01T08:00:00.000Z" });
    expect(selectBriefFindings([fresh, old], []).map((c) => c.isNew)).toEqual([true, true]);
    const chosen = selectBriefFindings([fresh, old], [{ date: "2026-12-08", generatedAt: previousAt, findingIds: [] }]);
    expect(chosen.map((c) => [c.finding.id, c.isNew])).toEqual([
      ["f-new", true],
      ["f-old", false],
    ]);
  });

  it("repeats a finding from the previous brief only when it was confirmed again since", () => {
    const again = finding("again", "pattern", { lastConfirmedAt: "2026-12-09T09:00:00.000Z" });
    const stale = finding("stale", "pattern", { lastConfirmedAt: "2026-12-08T11:00:00.000Z" });
    const fresh = finding("fresh", "trend", { firstSeenAt: "2026-12-09T08:00:00.000Z" });
    const chosen = selectBriefFindings([again, stale, fresh], [{ date: "2026-12-08", generatedAt: previousAt, findingIds: ["again", "stale"] }]);
    expect(chosen.map((c) => c.finding.id)).toEqual(["again", "fresh"]);
  });

  it("writes nothing when every candidate was in the previous two briefs and nothing is new", () => {
    const a = finding("a", "pattern", { firstSeenAt: "2026-12-01T00:00:00.000Z", lastConfirmedAt: "2026-12-09T09:00:00.000Z" });
    const b = finding("b", "trend", { firstSeenAt: "2026-12-01T00:00:00.000Z" });
    const previous = [
      { date: "2026-12-08", generatedAt: previousAt, findingIds: ["a"] },
      { date: "2026-12-07", generatedAt: new Date("2026-12-07T12:00:00.000Z"), findingIds: ["b"] },
    ];
    expect(selectBriefFindings([a, b], previous)).toEqual([]);
    const c = finding("c", "trend", { firstSeenAt: "2026-12-01T00:00:00.000Z" });
    expect(selectBriefFindings([a, b, c], previous).map((x) => x.finding.id)).toEqual(["a", "b", "c"]);
  });
});

describe("brief: what the draft may say", () => {
  const supplied: AliasedFinding[] = [
    { alias: "F1", finding: finding("id-1", "pattern") },
    { alias: "F2", finding: finding("id-2", "pattern") },
    { alias: "F3", finding: finding("id-3", "pattern") },
    { alias: "F4", finding: finding("id-4", "trend") },
  ];
  const draft = (over: Partial<BriefDraft> = {}): BriefDraft => ({
    headline: "Lead with the fix, not the backstory.",
    know: [{ finding: "F1", line: "Short fix-first hooks keep working." }],
    create: [{ title: "Your fix-first post", idea: "Show one fix from your own week, before and after.", hook: "One change that saved my week.", format: "Single post", findings: ["F1"] }],
    ...over,
  });

  it("maps aliases to finding ids and drops lines about findings that were not supplied", () => {
    const out = enforceBrief(draft({ know: [{ finding: "F9", line: "Invented." }, { finding: "f2", line: "Real one." }] }), supplied);
    expect(out?.content.know).toEqual([{ finding_id: "id-2", line: "Real one." }]);
    expect(out?.findingIds).toEqual(["id-2", "id-1"]);
    expect(out?.report.droppedKnow).toBe(1);
  });

  it("keeps at most two lines about the same kind of finding in a row, and one line per finding", () => {
    const out = enforceBrief(
      draft({
        know: [
          { finding: "F1", line: "One." },
          { finding: "F2", line: "Two." },
          { finding: "F3", line: "Three in a row: dropped." },
          { finding: "F4", line: "A trend breaks the run." },
          { finding: "F3", line: "Now allowed." },
          { finding: "F3", line: "Same finding again: dropped." },
        ],
      }),
      supplied,
    );
    expect(out?.content.know.map((k) => k.finding_id)).toEqual(["id-1", "id-2", "id-4", "id-3"]);
  });

  it("drops ideas without a supplied finding and ideas that copy an evidence post", () => {
    const out = enforceBrief(
      draft({
        create: [
          { title: "Ungrounded", idea: "Something with no source.", hook: "Hook.", format: "Post", findings: ["F42"] },
          { title: "Copied", idea: "Retell it.", hook: "I audited 37 sites this year and the single pattern that quietly cost them most", format: "Post", findings: ["F1"] },
          { title: "Fine", idea: "Show one fix from your own work.", hook: "The one fix I would make first.", format: "Thread", findings: ["F1", "F4"] },
        ],
      }),
      supplied,
    );
    expect(out?.content.create.map((c) => c.title)).toEqual(["Fine"]);
    expect(out?.content.create[0].finding_ids).toEqual(["id-1", "id-4"]);
    expect(out?.report.copied).toBe(1);
  });

  it("removes sentences whose figures the referenced evidence does not support", () => {
    const out = enforceBrief(
      draft({
        headline: "Posts like this get 5x more replies. Lead with the fix.",
        know: [{ finding: "F1", line: "It reached 412K views. Hooks like it get 73% more saves." }],
      }),
      supplied,
    );
    expect(out?.content.headline).toBe("Lead with the fix.");
    expect(out?.content.know[0].line).toBe("It reached 412K views.");
    expect(out?.report.figuresRemoved).toBe(2);
  });

  it("falls back to a plain headline and returns null when nothing survives", () => {
    const out = enforceBrief(draft({ headline: "Everyone gets 9x more reach." }), supplied);
    expect(out?.content.headline).toBe("Start with: Finding id-1");
    expect(enforceBrief(draft({ know: [{ finding: "F7", line: "x" }], create: [] }), supplied)).toBeNull();
  });
});

/* ------------------------------------------------------------------------------------------------
 * Digests and alerts
 * ---------------------------------------------------------------------------------------------- */

describe("digest and alert eligibility", () => {
  const base = { digestHourUtc: 15, unsubscribedAll: false, lastDigestAt: null };

  it("sends digests only in the configured hour, weekly ones only on Mondays, never twice a day", () => {
    expect(digestDue({ ...base, now: NOW, preference: "daily" })).toBe("daily");
    expect(digestDue({ ...base, now: new Date("2026-12-09T14:59:00.000Z"), preference: "daily" })).toBeNull();
    expect(digestDue({ ...base, now: NOW, preference: "weekly" })).toBeNull();
    expect(digestDue({ ...base, now: new Date("2026-12-07T15:10:00.000Z"), preference: "weekly" })).toBe("weekly");
    expect(digestDue({ ...base, now: NOW, preference: "off" })).toBeNull();
    expect(digestDue({ ...base, now: NOW, preference: "daily", unsubscribedAll: true })).toBeNull();
    expect(digestDue({ ...base, now: NOW, preference: "daily", lastDigestAt: new Date("2026-12-09T00:10:00.000Z") })).toBeNull();
    expect(digestDue({ ...base, now: NOW, preference: "daily", lastDigestAt: new Date("2026-12-08T15:10:00.000Z") })).toBe("daily");
  });

  it("catches up later the same day on a digest hour no tick ran in — once, and never before the hour", () => {
    // NOW is 15:30 UTC on 2026-12-09.
    expect(digestPass(NOW, 15, null)).toBe("on_time");
    expect(digestPass(NOW, 15, "2026-12-09")).toBe("on_time");
    expect(digestPass(NOW, 14, null)).toBe("catch_up");
    expect(digestPass(NOW, 14, "2026-12-08")).toBe("catch_up");
    expect(digestPass(NOW, 14, "2026-12-09")).toBeNull();
    expect(digestPass(NOW, 16, null)).toBeNull();
    expect(digestDue({ ...base, digestHourUtc: 14, now: NOW, preference: "daily" })).toBeNull();
    expect(digestDue({ ...base, digestHourUtc: 14, now: NOW, preference: "daily", catchUp: true })).toBe("daily");
    expect(digestDue({ ...base, digestHourUtc: 16, now: NOW, preference: "daily", catchUp: true })).toBeNull();
    expect(digestDue({ ...base, digestHourUtc: 14, now: NOW, preference: "daily", catchUp: true, lastDigestAt: new Date("2026-12-09T14:05:00.000Z") })).toBeNull();
    expect(readDigestDay({ date: "2026-12-09" })).toBe("2026-12-09");
    expect(readDigestDay("2026-12-09")).toBeNull();
  });

  it("caps alerts per day, counting sent and queued ones", () => {
    expect(alertSlotsLeft({ alertsPerDay: 1, sentToday: 0, queuedToday: 0 })).toBe(1);
    expect(alertSlotsLeft({ alertsPerDay: 1, sentToday: 1, queuedToday: 0 })).toBe(0);
    expect(alertSlotsLeft({ alertsPerDay: 3, sentToday: 1, queuedToday: 1 })).toBe(1);
    expect(alertSlotsLeft({ alertsPerDay: 0, sentToday: 0, queuedToday: 0 })).toBe(0);
  });

  it("alerts only on new, demonstrated, strong findings the customer has not dismissed or been told about", () => {
    const since = new Date("2026-12-09T00:00:00.000Z");
    const items = [
      { id: "strong", evidenceLevel: "demonstrated" as const, score: 92, firstSeenAt: "2026-12-09T10:00:00.000Z" },
      { id: "signal", evidenceLevel: "signal" as const, score: 95, firstSeenAt: "2026-12-09T10:00:00.000Z" },
      { id: "weak", evidenceLevel: "demonstrated" as const, score: 79, firstSeenAt: "2026-12-09T10:00:00.000Z" },
      { id: "old", evidenceLevel: "demonstrated" as const, score: 99, firstSeenAt: "2026-12-08T10:00:00.000Z" },
      { id: "dismissed", evidenceLevel: "demonstrated" as const, score: 99, firstSeenAt: "2026-12-09T11:00:00.000Z" },
      { id: "best", evidenceLevel: "demonstrated" as const, score: 97, firstSeenAt: "2026-12-09T12:00:00.000Z" },
    ];
    expect(alertCandidates(items, { since, excluded: new Set(["dismissed"]) })).toEqual(["best", "strong"]);
    expect(alertsSince(null, NOW).toISOString()).toBe("2026-12-08T15:30:00.000Z");
    expect(alertsSince(new Date("2026-12-09T09:00:00.000Z"), NOW).toISOString()).toBe("2026-12-09T09:00:00.000Z");
    expect(alertsSince(new Date("2026-11-01T09:00:00.000Z"), NOW).toISOString()).toBe("2026-12-08T15:30:00.000Z");
  });

  it("composes a digest from a new brief and new findings, and nothing from old ones", () => {
    const url = (path: string) => `https://app.example${path}`;
    const content = { headline: "Lead with the fix.", know: [{ finding_id: "id-1", line: "Fix-first hooks work." }], create: [{ title: "T", idea: "I", hook: "H", format: "F", finding_ids: ["id-1"] }] };
    const composed = composeDigest({ brief: { content, isNew: true }, newFindings: [finding("id-1"), finding("id-9")], url });
    expect(composed?.headline).toBe("Lead with the fix.");
    expect(composed?.know.map((k) => k.url)).toEqual(["https://app.example/today?finding=id-1", "https://app.example/today?finding=id-9"]);
    expect(composed?.create).toEqual([{ title: "T", idea: "I" }]);
    expect(composeDigest({ brief: { content, isNew: false }, newFindings: [], url })).toBeNull();
  });
});

/* ------------------------------------------------------------------------------------------------
 * Onboarding, housekeeping, pauses
 * ---------------------------------------------------------------------------------------------- */

describe("onboarding text gate", () => {
  it("refuses empty, tiny and reference-only text without asking anyone", () => {
    expect(onboardingTextGate("")).toEqual({ ok: false, reason: "empty" });
    expect(onboardingTextGate("   ")).toEqual({ ok: false, reason: "empty" });
    expect(onboardingTextGate("hi")).toEqual({ ok: false, reason: "too_short" });
    expect(onboardingTextGate("https://example.com/about")).toEqual({ ok: false, reason: "only_references" });
    expect(onboardingTextGate("@someone")).toEqual({ ok: false, reason: "only_references" });
    expect(onboardingTextGate("@someone example.com me@example.com")).toEqual({ ok: false, reason: "only_references" });
    expect(onboardingTextGate(42)).toEqual({ ok: false, reason: "empty" });
  });

  it("accepts real text, tidied", () => {
    expect(onboardingTextGate("  SEO  ")).toEqual({ ok: true, text: "SEO" });
    expect(onboardingTextGate("I run a bakery, see example.com")).toEqual({ ok: true, text: "I run a bakery, see example.com" });
  });

  it("follows only generic names, once each, at most five", () => {
    const g = (name: string) => ({ name, description: "", scope: "", include: [], exclude: [] });
    const out = acceptableTopics([g("Technical SEO"), g("technical seo"), g("Tips from @someone"), g("example.com news"), g("A"), g("B"), g("C"), g("D"), g("E")]);
    expect(out.map((t) => t.name)).toEqual(["Technical SEO", "A", "B", "C", "D"]);
  });

  it("keeps the other focus fields when the summary is saved", () => {
    expect(mergeFocus({ industries: ["food"], summary: "old" }, "  New   summary ")).toEqual({ industries: ["food"], summary: "New summary" });
    expect(mergeFocus(null, "")).toEqual({});
  });
});

describe("housekeeping day gate and pauses", () => {
  it("runs the daily pass once per UTC day, and again when a running pass died", () => {
    expect(dailyDue(null, NOW)).toBe(true);
    expect(dailyDue({ date: "2026-12-08", status: "done", at: "2026-12-08T10:00:00.000Z" }, NOW)).toBe(true);
    expect(dailyDue({ date: "2026-12-09", status: "done", at: "2026-12-09T10:00:00.000Z" }, NOW)).toBe(false);
    expect(dailyDue({ date: "2026-12-09", status: "running", at: "2026-12-09T15:20:00.000Z" }, NOW)).toBe(false);
    expect(dailyDue({ date: "2026-12-09", status: "running", at: "2026-12-09T14:00:00.000Z" }, NOW)).toBe(true);
    expect(readDaily({ date: "2026-12-09", status: "odd", at: "x" })).toBeNull();
  });

  it("holds paid agents for either pause and unpaid agents only for the full pause", () => {
    const off = { allPaidBackground: false, allBackground: false, userResearch: false };
    expect(pauseReason({ paid: true }, off)).toBeNull();
    expect(pauseReason({ paid: true }, { ...off, allPaidBackground: true })).toBe("paid background work is paused");
    expect(pauseReason({ paid: false }, { ...off, allPaidBackground: true })).toBeNull();
    expect(pauseReason({ paid: false }, { ...off, allBackground: true })).toBe("all background work is paused");
    expect(pauseReason({ paid: false, paused: true }, off)).toBe("this agent is paused");
  });
});
