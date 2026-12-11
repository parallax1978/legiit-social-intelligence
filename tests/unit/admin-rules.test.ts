import { describe, expect, it } from "vitest";
import { describeAudit, dropShadowedRows } from "@/lib/admin/audit-text";
import { describeConfig, modeNotes } from "@/lib/admin/config-status";
import { isOperator } from "@/lib/admin/guard";
import { databaseCheck, emailCheck, providerCheck, schedulerCheck, workerCheck, worstState } from "@/lib/admin/health-rules";
import type { Actor } from "@/lib/auth/actor";
import type { Db } from "@/lib/supabase/service";

const NOW = new Date("2091-05-01T12:00:00Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const MIN = 60_000;

describe("who counts as an operator", () => {
  const base: Actor = { userId: "u", email: "o@example.test", emailVerified: true, isAdmin: true, via: "session", scopes: ["*"], db: {} as Db };
  it("needs an admin, a confirmed email and a browser session", () => {
    expect(isOperator(base)).toBe(true);
    expect(isOperator(null)).toBe(false);
    expect(isOperator(undefined)).toBe(false);
    expect(isOperator({ ...base, isAdmin: false })).toBe(false);
    expect(isOperator({ ...base, emailVerified: false })).toBe(false);
    expect(isOperator({ ...base, via: "api_key" })).toBe(false);
  });
});

describe("health rules", () => {
  it("database", () => {
    expect(databaseCheck({ ok: true, latencyMs: 40 }).state).toBe("ok");
    expect(databaseCheck({ ok: true, latencyMs: 4000 }).state).toBe("warn");
    expect(databaseCheck({ ok: false, error: "refused" })).toMatchObject({ state: "error", detail: expect.stringContaining("refused") });
  });

  it("Grok key", () => {
    expect(providerCheck(null).state).toBe("warn");
    expect(providerCheck({ ok: false, detail: "Key is disabled.", checkedAt: ago(MIN) })).toMatchObject({ state: "error", detail: "Key is disabled." });
  });

  it("email", () => {
    expect(emailCheck({ transport: "none", sent24h: 0, failed24h: 0, production: true }).state).toBe("error");
    expect(emailCheck({ transport: "none", sent24h: 0, failed24h: 0, production: false }).state).toBe("off");
    expect(emailCheck({ transport: "resend", sent24h: 0, failed24h: 3, production: true }).state).toBe("error");
    expect(emailCheck({ transport: "resend", sent24h: 9, failed24h: 1, production: true }).state).toBe("warn");
    expect(emailCheck({ transport: "resend", sent24h: 9, failed24h: 0, production: true })).toMatchObject({ state: "ok", detail: expect.stringContaining("9 emails sent") });
    expect(emailCheck({ transport: "mailpit", sent24h: 1, failed24h: 0, production: false }).state).toBe("ok");
  });

  it("scheduler: every minute is fine, once a day is a warning, nothing is an error", () => {
    expect(schedulerCheck(null, NOW).state).toBe("error");
    expect(schedulerCheck({ at: ago(MIN), summary: { agentTicks: 2, sweeps: 1, recovered: 0, held: 0, failedSteps: 0 } }, NOW)).toMatchObject({
      state: "ok",
      detail: expect.stringContaining("2 agent ticks, 1 sweep queued"),
    });
    expect(schedulerCheck({ at: ago(MIN), summary: { failedSteps: 1 } }, NOW).state).toBe("warn");
    expect(schedulerCheck({ at: ago(3 * 60 * MIN), summary: {} }, NOW).state).toBe("warn");
    expect(schedulerCheck({ at: ago(30 * 60 * MIN), summary: {} }, NOW).state).toBe("error");
  });

  it("worker: ready work nobody picks up is reported", () => {
    expect(workerCheck(null, NOW, { count: 0, oldestAt: null }).state).toBe("warn");
    expect(workerCheck(null, NOW, { count: 3, oldestAt: ago(20 * MIN) }).state).toBe("error");
    const hb = { at: ago(2 * MIN), summary: { claimed: 4, done: 3, retried: 1, failed: 0 } };
    expect(workerCheck(hb, NOW, { count: 0, oldestAt: null })).toMatchObject({ state: "ok", detail: expect.stringContaining("4 claimed, 3 done, 1 retried, 0 failed") });
    expect(workerCheck(hb, NOW, { count: 2, oldestAt: ago(10 * MIN) }).state).toBe("warn");
    expect(workerCheck({ at: ago(MIN), summary: { error: true } }, NOW, { count: 0, oldestAt: null }).state).toBe("error");
  });

  it("summarises several checks by the worst one", () => {
    expect(worstState(["ok", "warn", "ok"])).toBe("warn");
    expect(worstState(["ok", "error", "warn"])).toBe("error");
    expect(worstState(["off", "off"])).toBe("off");
    expect(worstState(["ok", "off"])).toBe("ok");
  });
});

describe("configuration in plain terms", () => {
  it("explains what is missing, required first, and copes with settings it does not know", () => {
    const items = describeConfig({ site_url: true, xai_api_key: false, cron_secret: true, app_secret: false, brand_new_flag: false, sneaky: "value" });
    expect(items.map((i) => i.key)).toEqual(["xai_api_key", "app_secret", "brand_new_flag", "site_url", "cron_secret"]);
    expect(items[0]).toMatchObject({ present: false, required: true, effect: expect.stringContaining("No research can run") });
    expect(items.find((i) => i.key === "brand_new_flag")).toMatchObject({ label: "Brand new flag", required: false });
    expect(items.some((i) => i.key === "sneaky")).toBe(false);
  });

  it("notes the offline provider and local email capture", () => {
    expect(modeNotes({ fakeProvider: true, emailTransport: "mailpit", production: false })).toHaveLength(3);
    expect(modeNotes({ fakeProvider: false, emailTransport: "resend", production: true })).toEqual([]);
  });
});

describe("change history wording", () => {
  it("describes console actions plainly", () => {
    const names = new Map([["standouts", "Standout Scout"]]);
    expect(describeAudit("policy.preset", "policy", { preset: "growth" })).toContain("Aggressive Database Growth");
    expect(describeAudit("admin.pause.set", "policy", { pause: "allPaidBackground", value: true })).toBe("Turned on the pause of paid background work.");
    expect(describeAudit("admin.pause.set", "policy", { pause: "userResearch", value: false })).toBe("Lifted the pause of new customer research.");
    expect(describeAudit("admin.agent.pause", "standouts", { agent: "standouts" }, names)).toBe("Paused Standout Scout.");
    expect(describeAudit("admin.agent.interval", "standouts", { agent: "standouts", from: 360, to: 240 }, names)).toBe("Standout Scout runs every 240 minutes (was 360).");
    expect(
      describeAudit("admin.policy.update", "policy", { title: "Email", changes: [{ path: "email.digestHourUtc", label: "Digest hour (UTC)", from: 14, to: 6 }] }),
    ).toBe("Email: Digest hour (UTC) 14 → 6.");
    expect(describeAudit("admin.allowance.grant", "0123456789abcdef", { kind: "research", amount: 3, day: "2091-05-01" })).toBe(
      "Granted 3 extra research for 2091-05-01 to account 01234567.",
    );
    expect(describeAudit("something.else", null, {})).toBe("something.else.");
  });

  it("hides the store's short row when the console wrote a detailed one for the same change", () => {
    const rows = [
      { id: 3, action: "admin.policy.update", actor_user_id: "a", created_at: "2091-05-01T12:00:01Z" },
      { id: 2, action: "policy.update", actor_user_id: "a", created_at: "2091-05-01T12:00:00Z" },
      { id: 1, action: "policy.update", actor_user_id: "a", created_at: "2091-05-01T10:00:00Z" },
    ];
    expect(dropShadowedRows(rows).map((r) => r.id)).toEqual([3, 1]);
  });
});
