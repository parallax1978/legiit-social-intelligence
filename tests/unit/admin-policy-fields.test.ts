import { describe, expect, it } from "vitest";
import {
  NON_FORM_PATHS,
  describeField,
  displayValue,
  labelFor,
  parseFieldValue,
  parseInterval,
  parseSectionForm,
  policyChanges,
  policyLeafPaths,
  policySections,
  rangeText,
  validatePatch,
  valueAt,
  type PolicyPatch,
} from "@/lib/admin/policy-fields";
import { DEFAULT_POLICY, PRESETS, applyPolicyPatch, type Policy } from "@/lib/settings/policy";

function formFor(policy: Policy, paths: string[], overrides: Record<string, string | null> = {}): (name: string) => string | null {
  return (name) => {
    if (name in overrides) return overrides[name];
    if (!paths.includes(name)) return null;
    const v = valueAt(policy, name);
    if (typeof v === "boolean") return v ? "on" : null;
    return String(v);
  };
}

describe("policy field catalogue", () => {
  it("offers every setting of the schema exactly once, except the pause switches and the preset label", () => {
    const leaves = policyLeafPaths();
    const offered = policySections().flatMap((s) => s.fields.map((f) => f.path));
    expect(new Set(offered).size).toBe(offered.length);
    expect([...offered].sort()).toEqual(leaves.filter((p) => !NON_FORM_PATHS.includes(p)).sort());
    for (const p of NON_FORM_PATHS) expect(leaves).toContain(p);
  });

  it("reads kinds and ranges from the schema itself", () => {
    expect(describeField("research.quick.maxRounds")).toMatchObject({ kind: "int", min: 1, max: 6 });
    expect(describeField("research.deep.metricChecks")).toMatchObject({ kind: "int", min: 0, max: 60 });
    expect(describeField("sources.minRelevance")).toMatchObject({ kind: "number", min: 0.3, max: 0.95 });
    expect(describeField("qualification.prior.p90")).toMatchObject({ kind: "number", min: 1, max: 1e9 });
    expect(describeField("sources.requireCitations")).toMatchObject({ kind: "boolean", min: null, max: null });
    expect(describeField("research.defaultDepth")).toMatchObject({ kind: "enum", options: ["quick", "standard", "deep"] });
    expect(describeField("models.planner")).toMatchObject({ kind: "text" });
    expect(() => describeField("research.quick.nope")).toThrow();
  });

  it("gives every field a label, an explanation and a plain range", () => {
    for (const section of policySections()) {
      expect(section.title.length).toBeGreaterThan(2);
      expect(section.description.length).toBeGreaterThan(10);
      for (const f of section.fields) {
        expect(f.label.length).toBeGreaterThan(2);
        expect(f.help.length).toBeGreaterThan(10);
        expect(rangeText(f).length).toBeGreaterThan(3);
      }
    }
    expect(rangeText(describeField("email.digestHourUtc"))).toBe("0 to 23, whole numbers");
    expect(rangeText(describeField("qualification.largeAccountFollowers"))).toBe("10,000 to 10,000,000 followers, whole numbers");
    expect(rangeText(describeField("sources.minRelevance"))).toBe("0.3 to 0.95");
    expect(labelFor("research.background.postsPerSearch")).toBe("Background sweeps: Posts asked for per search");
  });
});

describe("section forms", () => {
  const sections = policySections();
  const byKey = (key: string) => {
    const s = sections.find((x) => x.key === key);
    if (!s) throw new Error(key);
    return s;
  };

  it("turns an unchanged form into a patch that changes nothing", () => {
    for (const section of sections) {
      const paths = section.fields.map((f) => f.path);
      const parsed = parseSectionForm(section, formFor(DEFAULT_POLICY, paths));
      expect(parsed.errors).toEqual({});
      const checked = validatePatch(DEFAULT_POLICY, parsed.patch);
      expect(checked.ok).toBe(true);
      if (checked.ok) expect(policyChanges(DEFAULT_POLICY, checked.policy)).toEqual([]);
    }
  });

  it("refuses values outside the allowed range, per field", () => {
    const s = byKey("depth.quick");
    const paths = s.fields.map((f) => f.path);
    const parsed = parseSectionForm(s, formFor(DEFAULT_POLICY, paths, { "research.quick.maxRounds": "7", "research.quick.postsPerSearch": "12.5", "research.quick.baselineChecks": "" }));
    expect(Object.keys(parsed.errors).sort()).toEqual(["research.quick.baselineChecks", "research.quick.maxRounds", "research.quick.postsPerSearch"]);
    expect(parsed.errors["research.quick.maxRounds"]).toContain("1 to 6");
  });

  it("reads switches, choices, model names and grouped digits", () => {
    expect(parseFieldValue(describeField("sources.requireCitations"), null)).toEqual({ ok: true, value: false });
    expect(parseFieldValue(describeField("sources.requireCitations"), "on")).toEqual({ ok: true, value: true });
    expect(parseFieldValue(describeField("research.defaultDepth"), "deep")).toEqual({ ok: true, value: "deep" });
    expect(parseFieldValue(describeField("research.defaultDepth"), "huge").ok).toBe(false);
    expect(parseFieldValue(describeField("models.search"), "grok-4.3-fast")).toEqual({ ok: true, value: "grok-4.3-fast" });
    expect(parseFieldValue(describeField("models.search"), "grok 4; drop").ok).toBe(false);
    expect(parseFieldValue(describeField("qualification.strongReachViews"), "250,000")).toEqual({ ok: true, value: 250_000 });
    expect(parseFieldValue(describeField("sources.minRelevance"), "0.7")).toEqual({ ok: true, value: 0.7 });
  });

  it("applies a valid section edit and lists exactly what changed", () => {
    const s = byKey("email");
    const paths = s.fields.map((f) => f.path);
    const parsed = parseSectionForm(s, formFor(DEFAULT_POLICY, paths, { "email.digestHourUtc": "6" }));
    const checked = validatePatch(DEFAULT_POLICY, parsed.patch);
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    expect(checked.policy.email.digestHourUtc).toBe(6);
    expect(policyChanges(DEFAULT_POLICY, checked.policy)).toEqual([{ path: "email.digestHourUtc", label: "Digest hour (UTC)", from: 14, to: 6 }]);
  });

  it("reports schema violations by path", () => {
    const result = validatePatch(DEFAULT_POLICY, { queue: { workerBatch: 99 } } as PolicyPatch);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(Object.keys(result.errors)).toEqual(["queue.workerBatch"]);
  });
});

describe("preset previews", () => {
  it("lists every difference between presets, leaving pauses and the label out", () => {
    const paused: Policy = { ...PRESETS.balanced, pauses: { allPaidBackground: true, allBackground: false, userResearch: true } };
    const changes = policyChanges(paused, { ...PRESETS.deep, pauses: paused.pauses }, ["preset", "pauses"]);
    expect(changes.length).toBeGreaterThan(10);
    expect(changes.some((c) => c.path.startsWith("pauses"))).toBe(false);
    expect(changes.find((c) => c.path === "research.defaultDepth")).toEqual({ path: "research.defaultDepth", label: "Default depth", from: "standard", to: "deep" });
    // Applying the listed changes to Balanced gives Deep Intelligence.
    let rebuilt: Policy = PRESETS.balanced;
    for (const c of changes) {
      const patch: Record<string, unknown> = {};
      const parts = c.path.split(".");
      let cursor = patch;
      parts.slice(0, -1).forEach((p) => {
        cursor[p] = {};
        cursor = cursor[p] as Record<string, unknown>;
      });
      cursor[parts[parts.length - 1]] = c.to;
      rebuilt = applyPolicyPatch(rebuilt, patch as PolicyPatch);
    }
    expect({ ...rebuilt, preset: "deep" }).toEqual(PRESETS.deep);
  });

  it("shows values plainly", () => {
    expect(displayValue(true)).toBe("On");
    expect(displayValue(false)).toBe("Off");
    expect(displayValue(100_000)).toBe("100,000");
    expect(displayValue(0.25)).toBe("0.25");
    expect(displayValue("grok-4.7")).toBe("grok-4.7");
  });
});

describe("agent intervals", () => {
  it("accepts whole minutes from 5 to one week", () => {
    expect(parseInterval("5")).toEqual({ ok: true, value: 5 });
    expect(parseInterval("10080")).toEqual({ ok: true, value: 10_080 });
    expect(parseInterval("4").ok).toBe(false);
    expect(parseInterval("10081").ok).toBe(false);
    expect(parseInterval("60.5").ok).toBe(false);
    expect(parseInterval(null).ok).toBe(false);
  });
});
