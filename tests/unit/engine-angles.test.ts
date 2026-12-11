import { describe, expect, it } from "vitest";
import {
  addDays,
  angleSearchSpec,
  clampDates,
  cleanHandles,
  cleanQueries,
  dayOf,
  findPostUrl,
  keySlug,
  namesHandle,
  sanitizeAngles,
  type SanitizeOptions,
} from "@/lib/research/engine/angles";
import { AngleSchema, type Angle } from "@/lib/research/types";

const TODAY = "2026-12-11";

/** A fingerprint that sees what makes two searches equivalent (like fingerprintSearch, without hashing). */
function print(angle: Angle): string {
  const spec = angleSearchSpec(angle, "topic-1");
  return JSON.stringify({ ...spec, queries: (spec.queries ?? []).map((q) => q.toLowerCase().replace(/\s+/g, " ")).sort() });
}

function opts(extra: Partial<SanitizeOptions> = {}): SanitizeOptions {
  return { today: TODAY, windowDays: 14, maxAngles: 5, question: "What works for sourdough baking?", lensByIntent: null, fingerprint: print, ...extra };
}

function raw(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    key: "whatever",
    purpose: "Sourdough posts that performed strongly",
    intent: "top_content",
    instructions: "Find the strongest posts about sourdough.",
    queries: ['"sourdough" min_faves:200'],
    from_date: null,
    to_date: null,
    allow_handles: [],
    exclude_handles: [],
    lens: null,
    ...extra,
  };
}

describe("sanitizeAngles", () => {
  it("drops anything that is not a usable angle", () => {
    const out = sanitizeAngles(
      [
        null,
        "top_content",
        raw({ intent: "viral_stuff" }),
        raw({ queries: [] }),
        raw({ queries: ["   ", 42] }),
        raw({ purpose: "  " }),
        raw({ instructions: "" }),
        raw({ purpose: "Kept one" }),
      ],
      opts(),
    );
    expect(out).toHaveLength(1);
    expect(out[0].angle.purpose).toBe("Kept one");
    expect(AngleSchema.safeParse(out[0].angle).success).toBe(true);
  });

  it("cleans queries: one line, at most 160 characters, no repeats, at most 3", () => {
    const long = "x".repeat(400);
    const [only] = sanitizeAngles([raw({ queries: ["  sourdough \n  starter  tips ", "SOURDOUGH STARTER TIPS", long, "crumb", "oven spring"] })], opts());
    expect(only.angle.queries).toEqual(["sourdough starter tips", "x".repeat(160), "crumb"]);
  });

  it("keeps named accounts only when the customer's question names them", () => {
    const question = "What is @BakerAnna posting about sourdough? See https://x.com/crumbking/status/1866000000000000000";
    const [angle] = sanitizeAngles([raw({ intent: "specific", allow_handles: ["@BakerAnna", "crumbking", "ann", "not a handle", "someone_else"] })], opts({ question }));
    expect(angle.angle.allow_handles).toEqual(["bakeranna", "crumbking"]);
    expect(angle.angle.exclude_handles).toEqual([]);

    const [mission] = sanitizeAngles([raw({ allow_handles: ["bakeranna"] })], opts({ question: null }));
    expect(mission.angle.allow_handles).toEqual([]);
  });

  it("validates excluded handles and drops them when the search is restricted to accounts", () => {
    const many = Array.from({ length: 30 }, (_, i) => `@user_${i}`);
    const [angle] = sanitizeAngles([raw({ exclude_handles: [...many, "bad-handle!", "waytoolonghandle_123"] })], opts());
    expect(angle.angle.exclude_handles).toHaveLength(20);
    expect(angle.angle.exclude_handles[0]).toBe("user_0");
    expect(angle.angle.exclude_handles.every((h) => /^[a-z0-9_]{1,15}$/.test(h))).toBe(true);

    const [restricted] = sanitizeAngles([raw({ allow_handles: ["anna"], exclude_handles: ["bob"] })], opts({ question: "posts by @anna" }));
    expect(restricted.angle.allow_handles).toEqual(["anna"]);
    expect(restricted.angle.exclude_handles).toEqual([]);
  });

  it("clamps dates into the last 90 days and fills the brief's window when none is given", () => {
    const [defaulted, clamped, swapped, invalid] = sanitizeAngles(
      [
        raw({ purpose: "a" }),
        raw({ purpose: "b", from_date: "2020-01-01", to_date: "2030-01-01" }),
        raw({ purpose: "c", from_date: "2026-12-10", to_date: "2026-12-01" }),
        raw({ purpose: "d", from_date: "2026-02-31", to_date: "yesterday", queries: ["sourdough crumb"] }),
      ],
      opts(),
    );
    expect([defaulted.angle.from_date, defaulted.angle.to_date]).toEqual(["2026-11-27", TODAY]);
    expect([clamped.angle.from_date, clamped.angle.to_date]).toEqual([addDays(TODAY, -90), TODAY]);
    expect([swapped.angle.from_date, swapped.angle.to_date]).toEqual(["2026-12-01", "2026-12-10"]);
    expect([invalid.angle.from_date, invalid.angle.to_date]).toEqual(["2026-11-27", TODAY]);
  });

  it("gives every angle a valid key that is unique within the run", () => {
    const out = sanitizeAngles(
      [raw({ queries: ["a"] }), raw({ queries: ["b"] }), raw({ purpose: "!!!", queries: ["c"] })],
      opts({ takenKeys: ["sourdough-posts-that-performed-s-1"] }),
    );
    const keys = out.map((o) => o.angle.key);
    expect(new Set(keys).size).toBe(3);
    expect(keys).not.toContain("sourdough-posts-that-performed-s-1");
    expect(keys[0]).toBe("sourdough-posts-that-performed-s-1-2");
    for (const key of keys) expect(key).toMatch(/^[a-z0-9][a-z0-9_-]{1,40}$/);
    expect(keys[2]).toBe("top-content-3");
  });

  it("drops exact duplicates and searches the run already made, and caps the count", () => {
    const first = raw({ queries: ["sourdough tips"] });
    const same = raw({ purpose: "Worded differently", queries: ["  Sourdough   TIPS "] });
    const other = raw({ queries: ["sourdough crumb"] });
    const out = sanitizeAngles([first, same, other], opts());
    expect(out.map((o) => o.angle.queries[0])).toEqual(["sourdough tips", "sourdough crumb"]);

    const already = sanitizeAngles([first, other], opts({ takenFingerprints: [out[0].fingerprint] }));
    expect(already.map((o) => o.angle.queries[0])).toEqual(["sourdough crumb"]);

    const capped = sanitizeAngles([first, other, raw({ queries: ["third"] })], opts({ maxAngles: 2 }));
    expect(capped).toHaveLength(2);
    expect(sanitizeAngles([first], opts({ maxAngles: 0 }))).toEqual([]);
  });

  it("copies the lens of a background sweep from its intent, and never trusts a lens from the planner otherwise", () => {
    const lensByIntent = { top_content: "standouts", audience_voice: "voices" } as const;
    const out = sanitizeAngles([raw({ lens: "bogus" }), raw({ intent: "audience_voice", queries: ["q2"] }), raw({ intent: "debate", queries: ["q3"] })], opts({ lensByIntent, question: null }));
    expect(out.map((o) => o.angle.lens)).toEqual(["standouts", "voices", null]);
    const customer = sanitizeAngles([raw({ lens: "standouts" })], opts());
    expect(customer[0].angle.lens).toBeNull();
  });
});

describe("angle helpers", () => {
  it("cleans queries and handles on their own", () => {
    expect(cleanQueries("not a list")).toEqual([]);
    expect(cleanHandles(["@Anna", "anna", "ANNA", "x".repeat(16), 7])).toEqual(["anna"]);
  });

  it("recognises a handle only as a whole word", () => {
    expect(namesHandle("ask @ana about it", "ana")).toBe(true);
    expect(namesHandle("https://x.com/ana/status/1", "ana")).toBe(true);
    expect(namesHandle("bananas are great", "ana")).toBe(false);
    expect(namesHandle("@ana_b posted", "ana")).toBe(false);
  });

  it("clamps a date range", () => {
    expect(clampDates(null, null, { today: TODAY, windowDays: 400 })).toEqual({ from: addDays(TODAY, -90), to: TODAY });
    expect(clampDates("2026-12-05", null, { today: TODAY, windowDays: 7 })).toEqual({ from: "2026-12-05", to: TODAY });
  });

  it("makes key slugs", () => {
    expect(keySlug("Café crème — what works?", "top_content")).toBe("cafe-creme-what-works");
    expect(keySlug("日本語", "rising_content")).toBe("rising-content");
    expect(keySlug("a".repeat(100), "x").length).toBeLessThanOrEqual(32);
  });

  it("finds a post link in a question", () => {
    expect(findPostUrl("Why did (https://twitter.com/Anna/status/1866000000000000000?s=20) work?")).toBe("https://x.com/Anna/status/1866000000000000000");
    expect(findPostUrl("look at x.com/i/status/1866000000000000000.")).toBe("https://x.com/i/status/1866000000000000000");
    expect(findPostUrl("no link here, just https://example.com/status/1")).toBeNull();
  });

  it("marks excluded accounts apart from restricted ones in the search identity", () => {
    const base = sanitizeAngles([raw({ exclude_handles: ["anna"] })], opts())[0].angle;
    expect(angleSearchSpec(base, null).handles).toEqual(["-anna"]);
    expect(dayOf(new Date("2026-12-11T23:59:59Z"))).toBe(TODAY);
  });
});
