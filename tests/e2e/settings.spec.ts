/**
 * Settings and "Invite friends", in a real browser against the running app and the local
 * database: profile, emails, password, sign out, developer keys (including the extension
 * shortcut and revoking), today's allowances, referrals and deleting an account.
 *
 *   npx playwright test tests/e2e/settings.spec.ts
 *
 * Every account here is made for this run (settings-<random>@example.test, confirmed through the
 * local admin API) and removed at the end, together with the rows the run created. Sign-ins are
 * kept to two per project: sign-in attempts are limited per network address, and local runs share one.
 */
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { type BrowserContext, type Page, type TestInfo, expect, test } from "@playwright/test";
import type { Database } from "../../src/lib/supabase/database.types";

/* ------------------------------------------------------------------------------------------------
 * Local database and accounts
 * ---------------------------------------------------------------------------------------------- */

function readEnvFile(): Record<string, string> {
  try {
    const text = readFileSync(resolve(__dirname, "../../.env.local"), "utf8");
    const out: Record<string, string> = {};
    for (const line of text.split("\n")) {
      const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
      if (match) out[match[1]] = match[2].replace(/^(['"])(.*)\1$/, "$2");
    }
    return out;
  } catch {
    return {};
  }
}

const fileEnv = readEnvFile();
const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL ?? fileEnv.NEXT_PUBLIC_SUPABASE_URL ?? "";
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY ?? fileEnv.SUPABASE_SERVICE_ROLE_KEY ?? "";

let cachedDb: SupabaseClient<Database, "intel"> | null = null;
function db(): SupabaseClient<Database, "intel"> {
  if (!SUPABASE_URL || !SERVICE_KEY) throw new Error("Set NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (or .env.local) to run these tests.");
  cachedDb ??= createClient<Database, "intel">(SUPABASE_URL, SERVICE_KEY, {
    db: { schema: "intel" },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return cachedDb;
}

type Account = { id: string; email: string; password: string };

const created: Account[] = [];

function newPassword(): string {
  return `Kx7-${randomBytes(6).toString("hex")}-Qz!`;
}

/**
 * A confirmed account. `signsIn` also gives it its profile now: an account without one counts as a
 * new sign-up at its first sign-in, and sign-ups are limited per network address, which every run
 * on this machine shares.
 */
async function createAccount(label: string, opts: { signsIn?: boolean } = {}): Promise<Account> {
  const email = `settings-${label}-${randomBytes(4).toString("hex")}@example.test`;
  const password = newPassword();
  const { data, error } = await db().auth.admin.createUser({ email, password, email_confirm: true, app_metadata: { li_origin: "intel" } });
  if (error || !data.user) throw new Error(`Could not create a test account: ${error?.message ?? "no user"}`);
  const account = { id: data.user.id, email, password };
  created.push(account);
  if (opts.signsIn) {
    const profile = await db().from("profiles").insert({ user_id: account.id });
    if (profile.error) throw new Error(`Could not create the test profile: ${profile.error.message}`);
  }
  return account;
}

/**
 * Sign-in attempts and password checks are limited per network address and app-wide per minute,
 * and every run on this machine shares those limits. When the app asks to slow down, wait and
 * try the whole step again rather than fail.
 */
const SLOW_DOWN = /Too many attempts|We're busy/;
const PATIENT_TIMEOUT = 900_000;

/**
 * The per-account password-check counters of a test account. A "busy" answer still counts against
 * them, so waiting out the app-wide limit could otherwise lock the account for 15 minutes. These
 * rows belong to this run's own accounts.
 */
async function clearPasswordLimits(userId: string): Promise<void> {
  await db().from("rate_limits").delete().in("bucket", [`pwcheck:user:${userId}`, `pwupdate:user:${userId}`]);
}

async function patiently(page: Page, attempt: () => Promise<void>, settled: () => Promise<boolean>, opts: { account?: Account } = {}): Promise<void> {
  const slowDown = page.getByRole("alert").filter({ hasText: SLOW_DOWN });
  for (let round = 0; round < 16; round += 1) {
    if (opts.account) await clearPasswordLimits(opts.account.id);
    await attempt();
    await expect.poll(async () => (await settled()) || (await slowDown.count()) > 0, { timeout: 60_000 }).toBe(true);
    if (await settled()) return;
    await page.waitForTimeout(30_000);
  }
  throw new Error("The app kept asking to slow down.");
}

async function signIn(page: Page, account: Account, next: string): Promise<void> {
  await patiently(
    page,
    async () => {
      await open(page, `/login?next=${encodeURIComponent(next)}`);
      await page.getByLabel("Email address").fill(account.email);
      await page.getByLabel("Password", { exact: true }).fill(account.password);
      await page.getByRole("button", { name: "Sign in" }).click();
    },
    async () => new URL(page.url()).pathname === next,
  );
  await page.waitForLoadState("networkidle");
}

/** Open a page and wait until it has finished loading, so typing never races the page starting up. */
async function open(target: Page, path: string): Promise<void> {
  for (let tries = 0; ; tries += 1) {
    try {
      await target.goto(path);
      break;
    } catch (err) {
      // The development server drops a connection now and then while it recompiles.
      if (tries >= 4 || !/ERR_CONNECTION|ERR_EMPTY_RESPONSE|ERR_ABORTED/.test(String(err))) throw err;
      await target.waitForTimeout(3_000);
    }
  }
  await target.waitForLoadState("networkidle");
}

/** A browser context with the project's device settings (desktop or phone). */
async function deviceContext(browser: import("@playwright/test").Browser, info: TestInfo): Promise<BrowserContext> {
  const use = info.project.use;
  return browser.newContext({
    baseURL: use.baseURL,
    viewport: use.viewport,
    userAgent: use.userAgent,
    deviceScaleFactor: use.deviceScaleFactor,
    isMobile: use.isMobile,
    hasTouch: use.hasTouch,
  });
}

/** Operator settings that change what the pages say (defaults when the operator changed nothing). */
async function policyNumbers(): Promise<{ bonusPerReferral: number }> {
  const { data } = await db().from("settings").select("value").eq("key", "policy").maybeSingle();
  const value: unknown = data?.value;
  const usage = typeof value === "object" && value !== null && "usage" in value ? (value as { usage: unknown }).usage : null;
  const bonus = typeof usage === "object" && usage !== null && "referralBonusResearch" in usage ? (usage as { referralBonusResearch: unknown }).referralBonusResearch : null;
  return { bonusPerReferral: typeof bonus === "number" ? bonus : 2 };
}

/* ------------------------------------------------------------------------------------------------
 * The tests: one signed-in customer, in order
 * ---------------------------------------------------------------------------------------------- */

test.describe.configure({ mode: "serial" });

let owner: Account;
let context: BrowserContext;
let page: Page;
let referralCode = "";

test.beforeAll(async ({ browser }, info) => {
  info.setTimeout(PATIENT_TIMEOUT);
  owner = await createAccount("owner", { signsIn: true });
  context = await deviceContext(browser, info);
  page = await context.newPage();
  await signIn(page, owner, "/settings");
});

test.afterAll(async () => {
  await context?.close();
  const ids = created.map((account) => account.id);
  const emails = created.map((account) => account.email);
  if (referralCode) await db().from("referral_visits").delete().eq("code", referralCode);
  for (const id of ids) {
    await db().from("rate_limits").delete().like("bucket", `%${id}%`);
    await db().from("audit_log").delete().or(`actor_user_id.eq.${id},target.eq.${id}`);
    await db().from("email_log").delete().eq("user_id", id);
    // Deleting the account removes its profile, keys, referrals and preferences with it.
    await db().auth.admin.deleteUser(id);
  }
  if (emails.length > 0) await db().from("email_log").delete().in("to_email", emails);
  created.length = 0;
});

test("signed-out visitors are sent to sign in", async ({ page: fresh }) => {
  await fresh.goto("/settings/developer-keys");
  await fresh.waitForURL(/\/login\?next=%2Fsettings%2Fdeveloper-keys/);
  await expect(fresh.getByLabel("Email address")).toBeVisible();
});

test("profile: name, description, focus and time zone are saved", async () => {
  await open(page, "/settings");
  await expect(page.getByRole("heading", { name: "Profile", level: 2 })).toBeVisible();
  await expect(page.getByText(owner.email)).toBeVisible();

  await page.locator("#profile-name").fill("Sam Tester");
  await page.locator("#profile-description").fill("Short tips on home workouts for busy parents.");
  await page.locator("#profile-focus").fill("Ten-minute home workouts for parents of young children.");
  await page.locator("#profile-timezone").selectOption("Europe/Paris");
  await page.getByRole("button", { name: "Save profile" }).click();
  await expect(page.getByRole("status").filter({ hasText: /^Saved\.$/ })).toBeVisible();

  const { data: saved } = await db().from("profiles").select("display_name, business_context, timezone, focus").eq("user_id", owner.id).single();
  expect(saved?.display_name).toBe("Sam Tester");
  expect(saved?.business_context).toBe("Short tips on home workouts for busy parents.");
  expect(saved?.timezone).toBe("Europe/Paris");
  expect(saved?.focus).toMatchObject({ summary: "Ten-minute home workouts for parents of young children." });

  await page.reload();
  await page.waitForLoadState("networkidle");
  await expect(page.locator("#profile-name")).toHaveValue("Sam Tester");
  await expect(page.locator("#profile-focus")).toHaveValue("Ten-minute home workouts for parents of young children.");
  await expect(page.locator("#profile-timezone")).toHaveValue("Europe/Paris");
});

test("profile: a new description replaces the old focus, and a focus that is too long is refused", async () => {
  await open(page, "/settings");
  await page.locator("#profile-description").fill("Weekly newsletter about strength training for runners.");
  await page.getByRole("button", { name: "Save profile" }).click();
  await expect(page.getByText("Saved. From now on we tailor your results to your new description.")).toBeVisible();
  await expect(page.locator("#profile-focus")).toHaveValue("");
  const { data: afterReset } = await db().from("profiles").select("business_context, focus").eq("user_id", owner.id).single();
  expect(afterReset?.business_context).toBe("Weekly newsletter about strength training for runners.");
  expect(afterReset?.focus).not.toHaveProperty("summary");

  // The field stops at 800 characters; a request that gets past it is still refused.
  await page.locator("#profile-focus").evaluate((element) => element.removeAttribute("maxlength"));
  await page.locator("#profile-focus").fill("a".repeat(801));
  await page.getByRole("button", { name: "Save profile" }).click();
  await expect(page.locator("#profile-focus-error")).toHaveText("Use 800 characters or fewer.");
  await expect(page.locator("#profile-focus")).toHaveAttribute("aria-invalid", "true");
  const { data: unchanged } = await db().from("profiles").select("focus").eq("user_id", owner.id).single();
  expect(unchanged?.focus).not.toHaveProperty("summary");
});

test("notifications: email choices are saved", async () => {
  await open(page, "/settings/notifications");
  await expect(page.getByText(`We send them to ${owner.email}`, { exact: false })).toBeVisible();
  const alerts = page.getByRole("switch", { name: /Breakout alerts/ });
  const wasOn = await alerts.isChecked();
  await page.getByText("Breakout alerts", { exact: true }).click();
  await expect(alerts).toBeChecked({ checked: !wasOn });
  await page.locator("#pref-digest").selectOption("weekly");
  await page.getByRole("button", { name: "Save preferences" }).click();
  await expect(page.getByRole("status").filter({ hasText: /^Saved\.$/ })).toBeVisible();

  const { data } = await db().from("email_preferences").select("content_alerts, digest").eq("user_id", owner.id).single();
  expect(data?.content_alerts).toBe(!wasOn);
  expect(data?.digest).toBe("weekly");
});

test("developer keys: a key is shown once, stored only as a hash, and can be revoked", async () => {
  await open(page, "/settings/developer-keys");
  await expect(page.getByText("No active keys", { exact: true })).toBeVisible();

  // Nothing ticked: refused with a reason, nothing created.
  await page.locator("#key-name").fill("Weekly report script");
  await page.locator("#key-scope-read").uncheck();
  await page.getByRole("button", { name: "Create key" }).click();
  await expect(page.locator("#key-scopes-error")).toHaveText("Choose at least one thing the key may do.");
  await expect(page.locator("#key-name")).toHaveValue("Weekly report script");

  await page.locator("#key-scope-read").check();
  await page.locator("#key-scope-research").check();
  await page.getByRole("button", { name: "Create key" }).click();
  const revealed = page.getByTestId("new-api-key");
  await expect(revealed).toBeVisible();
  const key = await revealed.inputValue();
  expect(key).toMatch(/^li_[2-9A-HJ-NP-Za-km-z]{8}_[2-9A-HJ-NP-Za-km-z]{32}$/);
  await expect(page.getByText("It can read and research.", { exact: false })).toBeVisible();

  const { data: rows } = await db().from("api_keys").select("id, name, prefix, scopes, created_via, key_hash, revoked_at").eq("user_id", owner.id);
  expect(rows).toHaveLength(1);
  const row = rows?.[0];
  if (!row) throw new Error("The new key was not stored.");
  expect(row.name).toBe("Weekly report script");
  expect(row.scopes).toEqual(["read", "research"]);
  expect(row.created_via).toBe("app");
  expect(row.key_hash).toBe(createHash("sha256").update(key, "utf8").digest("hex"));
  expect(key.startsWith(`${row.prefix}_`)).toBe(true);

  const listed = page.getByTestId("api-key-row").filter({ hasText: "Weekly report script" });
  await expect(listed).toContainText(`${row.prefix}…`);
  await expect(listed).toContainText("Read and research");
  await expect(listed).toContainText("Never used");

  await page.getByRole("button", { name: "I’ve copied it" }).click();
  await expect(revealed).toHaveCount(0);
  await page.reload();
  await page.waitForLoadState("networkidle");
  await expect(page.getByTestId("api-key-row")).toHaveCount(1);
  expect(await page.content()).not.toContain(key);

  // Revoke it: a confirmation first, then it moves to the keys that no longer work.
  await listed.getByRole("button", { name: "Revoke Weekly report script" }).click();
  const dialog = page.getByRole("dialog", { name: "Revoke “Weekly report script”?" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Revoke key" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId("api-key-row")).toHaveCount(0);
  await expect(page.getByText("Keys that no longer work (1)")).toBeVisible();
  const { data: revoked } = await db().from("api_keys").select("revoked_at").eq("id", row.id).single();
  expect(revoked?.revoked_at).not.toBeNull();
});

test("developer keys: the extension shortcut makes a key with everything the extension needs", async () => {
  await open(page, "/settings/developer-keys");
  await page.getByRole("button", { name: "Create extension key" }).click();
  const revealed = page.getByTestId("new-api-key");
  await expect(revealed).toBeVisible();
  const key = await revealed.inputValue();
  await expect(page.getByText("Paste this key and choose Connect.")).toBeVisible();

  const { data } = await db().from("api_keys").select("name, scopes, created_via, key_hash").eq("user_id", owner.id).is("revoked_at", null);
  expect(data).toHaveLength(1);
  const row = data?.[0];
  if (!row) throw new Error("The extension key was not stored.");
  expect(row).toMatchObject({ name: "Browser extension", scopes: ["read", "research", "write"], created_via: "extension" });
  expect(row.key_hash).toBe(createHash("sha256").update(key, "utf8").digest("hex"));

  const listed = page.getByTestId("api-key-row").filter({ hasText: "Browser extension" });
  await expect(listed).toContainText("Extension");
  await expect(listed).toContainText("Read, research and write");
  await expect(page.getByText("You already have an extension key.", { exact: false })).toBeVisible();
});

test("invite friends: link, visits, sign-ups, confirmed friends and the bonus, without naming anyone", async () => {
  const { data: profile } = await db().from("profiles").select("referral_code").eq("user_id", owner.id).single();
  referralCode = profile?.referral_code ?? "";
  expect(referralCode).toMatch(/^[A-Z2-9]{8}$/);

  const confirmedFriend = await createAccount("friend1");
  const newFriend = await createAccount("friend2");
  const day = new Date().toISOString().slice(0, 10);
  const inserted = await db()
    .from("referrals")
    .insert([
      { referrer_user_id: owner.id, referred_user_id: confirmedFriend.id, code: referralCode, status: "verified", verified_at: new Date().toISOString() },
      { referrer_user_id: owner.id, referred_user_id: newFriend.id, code: referralCode, status: "signed_up" },
    ]);
  expect(inserted.error).toBeNull();
  const visits = await db().from("referral_visits").upsert({ code: referralCode, day, visits: 3 }, { onConflict: "code,day" });
  expect(visits.error).toBeNull();
  const { bonusPerReferral } = await policyNumbers();

  await open(page, "/referrals");
  await expect(page.getByRole("heading", { name: "Invite friends", level: 1 })).toBeVisible();
  await expect(page.getByTestId("invite-link")).toHaveValue(new RegExp(`/\\?ref=${referralCode}$`));
  await expect(page.locator('dt:text-is("Visits") + dd')).toHaveText("3");
  await expect(page.locator('dt:text-is("Sign-ups") + dd')).toHaveText("2");
  await expect(page.locator('dt:text-is("Confirmed") + dd')).toHaveText("1");
  if (bonusPerReferral > 0) {
    await expect(page.locator('dt:text-is("Extra research") + dd')).toHaveText(`+${bonusPerReferral} a day`);
    await expect(page.getByText(`for up to 10 friends`, { exact: false })).toBeVisible();
  }

  const people = page.getByTestId("referral-row");
  await expect(people).toHaveCount(2);
  await expect(people.filter({ hasText: "Signed up, email not confirmed yet" })).toHaveCount(1);
  await expect(people.filter({ hasText: /Confirmed$/ })).toHaveCount(1);
  const html = await page.content();
  expect(html).not.toContain(confirmedFriend.email);
  expect(html).not.toContain(newFriend.email);
  expect(html).not.toContain(confirmedFriend.id);
});

test("usage: today's allowances, including the extra research from invites", async () => {
  const { bonusPerReferral } = await policyNumbers();
  await open(page, "/settings/usage");
  await expect(page.getByRole("heading", { name: "Today's allowances" })).toBeVisible();
  const main = page.getByRole("main");
  for (const label of ["Research", "Deep research", "Follow-up questions", "Creator reports", "Drafts", "Research with a developer key"]) {
    await expect(main.getByText(label, { exact: true })).toBeVisible();
  }
  await expect(main.getByText(/left today/).first()).toBeVisible();
  if (bonusPerReferral > 0) await expect(page.getByText(`Includes ${bonusPerReferral} extra a day for people you invited.`)).toBeVisible();
  await expect(page.getByText("never uses any of it", { exact: false })).toBeVisible();
});

test("security: the current password is required to change it", async () => {
  test.setTimeout(PATIENT_TIMEOUT);
  const next = newPassword();
  const fillForm = async (current: string) => {
    await open(page, "/settings/security");
    await page.getByLabel("Current password", { exact: true }).fill(current);
    await page.getByLabel("New password", { exact: true }).fill(next);
    await page.getByLabel("Type it again", { exact: true }).fill(next);
    await page.getByRole("button", { name: "Change password" }).click();
  };

  const wrong = page.locator("#password-current-error");
  await patiently(page, () => fillForm(`${owner.password}x`), () => wrong.isVisible(), { account: owner });
  await expect(wrong).toContainText("That password is not correct.");

  await patiently(page, () => fillForm(owner.password), async () => /\/settings\/security\?done=password$/.test(page.url()), { account: owner });
  await expect(page.getByText("Password changed")).toBeVisible();
  owner.password = next;

  // Still signed in here.
  await open(page, "/settings");
  await expect(page.locator("#profile-name")).toHaveValue("Sam Tester");
});

test("security: sign out, then sign in again with the new password", async () => {
  test.setTimeout(PATIENT_TIMEOUT);
  await open(page, "/settings/security");
  await page.getByRole("button", { name: "Sign out of this browser" }).click();
  await page.waitForURL(/\/login/);
  await page.goto("/settings");
  await page.waitForURL(/\/login\?next=%2Fsettings/);

  await signIn(page, owner, "/settings/delete-account");
  await expect(page.getByRole("heading", { name: "Delete your account" })).toBeVisible();
});

test("delete account: says what happens, needs the password, then removes the account and its data", async () => {
  test.setTimeout(PATIENT_TIMEOUT);
  const confirm = async (password: string) => {
    await open(page, "/settings/delete-account");
    await page.getByLabel("Type your password to confirm").fill(password);
    await page.getByRole("button", { name: "Delete my account" }).click();
  };
  await open(page, "/settings/delete-account");
  await expect(page.getByText("Public links you shared to your research, reports or drafts stop working.")).toBeVisible();
  await expect(page.getByText("Your invite link stops working", { exact: false })).toBeVisible();

  const wrong = page.locator("#delete-password-error");
  await patiently(page, () => confirm(`${owner.password}x`), () => wrong.isVisible(), { account: owner });
  await expect(wrong).toContainText("That password is not correct.");
  const { data: stillThere } = await db().auth.admin.getUserById(owner.id);
  expect(stillThere.user?.id).toBe(owner.id);

  await patiently(page, () => confirm(owner.password), async () => /\/login\?notice=account_deleted/.test(page.url()), { account: owner });

  const { data } = await db().auth.admin.getUserById(owner.id);
  expect(data.user).toBeNull();
  const [profile, keys, referrals] = await Promise.all([
    db().from("profiles").select("user_id").eq("user_id", owner.id),
    db().from("api_keys").select("id").eq("user_id", owner.id),
    db().from("referrals").select("id").eq("referrer_user_id", owner.id),
  ]);
  expect(profile.data).toEqual([]);
  expect(keys.data).toEqual([]);
  expect(referrals.data).toEqual([]);
});
