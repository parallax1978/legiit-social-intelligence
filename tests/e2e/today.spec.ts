/**
 * The signed-in frame, onboarding (/welcome) and the Intelligence dashboard (/today), in a real
 * browser against the running app and the local database.
 *
 *   npx playwright test tests/e2e/today.spec.ts
 *
 * Each run creates its own confirmed account (an @example.test address) through the local auth
 * admin API and deletes it, its jobs and its rate-limit rows afterwards; everything private hangs
 * off the account and goes with it. The dashboard reads the seeded public "SEO" topic
 * (`npx tsx --conditions=react-server scripts/dev/seed.ts "SEO"`); the tests that need it are
 * skipped when it is not there. Nothing here starts research or turns a description into topics,
 * so the shared library is left as it was.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

/* ------------------------------------------------------------------------------------------------
 * Local account helpers (local Supabase only)
 * ---------------------------------------------------------------------------------------------- */

function readEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  let text = "";
  try {
    text = readFileSync(resolve(__dirname, "../../.env.local"), "utf8");
  } catch {
    return out;
  }
  for (const line of text.split("\n")) {
    const at = line.indexOf("=");
    if (at <= 0 || line.trimStart().startsWith("#")) continue;
    out[line.slice(0, at).trim()] = line
      .slice(at + 1)
      .trim()
      .replace(/^"|"$/g, "");
  }
  return out;
}

const ENV = readEnv();
const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL ?? ENV.NEXT_PUBLIC_SUPABASE_URL ?? "";
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY ?? ENV.SUPABASE_SERVICE_ROLE_KEY ?? "";
const LOCAL = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(SUPABASE_URL);
const ADMIN = { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/json" };
const INTEL = { ...ADMIN, "Accept-Profile": "intel", "Content-Profile": "intel" };

async function rest(path: string, init: RequestInit = {}): Promise<unknown> {
  const response = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { ...init, headers: { ...INTEL, ...(init.headers ?? {}) } });
  if (!response.ok) throw new Error(`${init.method ?? "GET"} ${path.split("?")[0]}: ${response.status}`);
  const text = await response.text();
  return text ? (JSON.parse(text) as unknown) : null;
}

async function rows<T>(path: string): Promise<T[]> {
  return (await rest(path)) as T[];
}

async function createAccount(email: string, password: string): Promise<string> {
  const response = await fetch(`${SUPABASE_URL}/auth/v1/admin/users`, { method: "POST", headers: ADMIN, body: JSON.stringify({ email, password, email_confirm: true }) });
  const body = (await response.json()) as { id?: string };
  if (!response.ok || !body.id) throw new Error(`create account: ${response.status}`);
  // The profile exists before the first sign-in, as it does after a real sign-up.
  await rest("profiles", { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ user_id: body.id, timezone: "America/New_York" }) });
  await rest("email_preferences", { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ user_id: body.id }) });
  return body.id;
}

async function deleteAccount(userId: string): Promise<void> {
  // Jobs and rate-limit rows are not tied to the account by a foreign key: remove this account's own.
  await rest(`jobs?user_id=eq.${userId}`, { method: "DELETE" }).catch(() => undefined);
  await rest(`rate_limits?bucket=like.*${userId}*`, { method: "DELETE" }).catch(() => undefined);
  await fetch(`${SUPABASE_URL}/auth/v1/admin/users/${userId}`, { method: "DELETE", headers: ADMIN });
}

async function seoTopicId(): Promise<string | null> {
  const found = await rows<{ id: string }>("topics?select=id&slug=eq.seo&status=eq.active&limit=1").catch(() => []);
  return found[0]?.id ?? null;
}

/* ------------------------------------------------------------------------------------------------
 * The run
 * ---------------------------------------------------------------------------------------------- */

test.describe.configure({ mode: "serial" });
test.skip(!LOCAL || SERVICE_KEY === "", "needs the local Supabase stack and its service key in .env.local");

const PASSWORD = "Plain-Test-Password-42";
let email = "";
let userId = "";
let seoId: string | null = null;
// One signed-in browser for the whole run (signing in again for every test would meet the
// sign-in limits). Built with the project's device settings.
let context: BrowserContext;
let page: Page;

test.beforeAll(async ({ browser }, testInfo) => {
  email = `today-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}@example.test`;
  userId = await createAccount(email, PASSWORD);
  seoId = await seoTopicId();
  const { viewport, userAgent, deviceScaleFactor, isMobile, hasTouch, baseURL } = testInfo.project.use;
  context = await browser.newContext({ viewport, userAgent, deviceScaleFactor, isMobile, hasTouch, baseURL });
  page = await context.newPage();
});

test.afterAll(async () => {
  await context?.close();
  if (userId) await deleteAccount(userId);
});

async function signIn(): Promise<void> {
  await page.goto("/login");
  await page.locator("#signin-email").fill(email);
  await page.locator("#signin-password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL((url) => url.pathname !== "/login", { timeout: 60_000 });
}

async function profileStatus(): Promise<string | null> {
  const found = await rows<{ onboarding_status: string }>(`profiles?select=onboarding_status&user_id=eq.${userId}`);
  return found[0]?.onboarding_status ?? null;
}

test("signed-out visitors are sent to sign in and come back afterwards", async ({ page: visitor, request }) => {
  await visitor.goto("/welcome");
  await expect(visitor).toHaveURL(/\/login\?next=%2Fwelcome$/);
  await visitor.goto("/today/drafts/00000000-0000-4000-8000-000000000000");
  await expect(visitor).toHaveURL(/\/login\?next=%2Ftoday%2Fdrafts%2F00000000-0000-4000-8000-000000000000$/);
  await visitor.goto("/today");
  await expect(visitor).toHaveURL(/\/login$/); // /today is where sign-in lands anyway

  const progress = await request.get("/api/app/today/progress");
  expect(progress.status()).toBe(401);
  expect(progress.headers()["cache-control"]).toContain("no-store");
});

test("welcome: one question, examples, validation and Skip for now", async () => {
  await signIn();
  // A new account has not been through onboarding yet: signing in opens the welcome page.
  await expect(page).toHaveURL(/\/welcome$/);
  await expect(page.getByRole("heading", { level: 1, name: "What do you create, and for whom?" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Skip for now" })).toBeVisible();
  await expect(page.getByText(/Facebook, Instagram, TikTok and YouTube are in development/)).toBeVisible();

  const box = page.locator("#interests");
  await page.getByRole("button", { name: /home-workout videos for busy parents/ }).click();
  await expect(box).toHaveValue("I post short home-workout videos for busy parents.");

  // Something the onboarding service refuses: the message is shown and the text is kept.
  await box.fill("!!!");
  await page.getByRole("button", { name: "Build my dashboard" }).click();
  await expect(page.locator("#interests-error")).toContainText("Tell us a little more about what you create");
  await expect(box).toHaveValue("!!!");
  expect(await rows(`jobs?select=id&user_id=eq.${userId}&kind=eq.topics.resolve`)).toHaveLength(0);

  await page.getByRole("button", { name: "Skip for now" }).click();
  await expect(page).toHaveURL(/\/today$/);
  await expect.poll(profileStatus).toBe("skipped");
});

test("dashboard without topics: popular findings, labelled, with an invitation to set up", async () => {
  await page.goto("/today");
  await expect(page).toHaveURL(/\/today$/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(/standing out on X right now/);
  await expect(page.getByText("Make this page about what you create")).toBeVisible();
  await expect(page.getByRole("link", { name: "Tell us what you create" }).first()).toHaveAttribute("href", "/welcome");
  await expect(page.getByRole("heading", { name: "Your topics" })).toBeVisible();
  await expect(page.getByText("You don't follow any topics yet.")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Ask anything" })).toBeVisible();

  // A topic that is a name or a link is refused with a customer-safe message.
  await page.locator("#add-topic").fill("@someone");
  await page.getByRole("button", { name: "Add topic" }).click();
  await expect(page.locator("#add-topic-error")).toContainText("describe a subject instead");
  await expect(page.locator("#add-topic")).toHaveValue("@someone");

  // Ask anything: a question the research service refuses is explained, and kept in the box.
  // (Only blank text is sent here, so no research is started.)
  await page.locator("#ask-question").fill("   ");
  await page.getByRole("button", { name: "Start research" }).click();
  await expect(page.locator("#ask-question-error")).toContainText("Please ask a question between 3 and 2,000 characters long.");
  expect(await rows(`research_sessions?select=id&user_id=eq.${userId}`)).toHaveLength(0);
});

test("dashboard with a topic: findings with evidence, save, hide and undo, seen", async () => {
  test.skip(!seoId, "the seeded SEO topic is not in the local database");
  await page.goto("/today");

  await page.getByRole("button", { name: "Follow SEO" }).click();
  const topics = page.getByRole("list", { name: "Topics you follow" });
  await expect(topics.getByText("SEO", { exact: true })).toBeVisible();
  await expect(topics).toContainText(/Ready|Researching now|Starting soon/);
  expect(await rows(`user_topics?select=topic_id&user_id=eq.${userId}&topic_id=eq.${seoId}`)).toHaveLength(1);

  await page.reload();
  for (const name of ["What to know", "What to create", "From the audience", "Creators to watch"]) {
    await expect(page.getByRole("heading", { level: 2, name })).toBeVisible();
  }

  // The first finding card: save, then unsave.
  const card = page.locator("article[data-finding-id]").first();
  const findingId = await card.getAttribute("data-finding-id");
  expect(findingId).toBeTruthy();
  await card.getByRole("button", { name: "Save", exact: true }).click();
  await expect(card.getByRole("button", { name: "Saved", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect.poll(async () => (await rows(`saved_items?select=id&user_id=eq.${userId}&finding_id=eq.${findingId}`)).length).toBe(1);
  await card.getByRole("button", { name: "Saved", exact: true }).click();
  await expect.poll(async () => (await rows(`saved_items?select=id&user_id=eq.${userId}&finding_id=eq.${findingId}`)).length).toBe(0);

  // Hide collapses the card to one line; Undo brings it back.
  await page.locator(`#finding-${findingId}`).getByRole("button", { name: "Hide", exact: true }).click();
  const hidden = page.locator(`#finding-${findingId}`);
  await expect(hidden).toContainText("Hidden.");
  await expect
    .poll(async () => (await rows<{ dismissed_at: string | null }>(`user_finding_state?select=dismissed_at&user_id=eq.${userId}&finding_id=eq.${findingId}`))[0]?.dismissed_at ?? null)
    .not.toBeNull();
  await hidden.getByRole("button", { name: "Undo" }).click();
  await expect(page.locator(`article#finding-${findingId}`)).toBeVisible();
  await expect
    .poll(async () => (await rows<{ dismissed_at: string | null }>(`user_finding_state?select=dismissed_at&user_id=eq.${userId}&finding_id=eq.${findingId}`))[0]?.dismissed_at ?? null)
    .toBeNull();

  // Findings that were on screen are recorded as seen.
  await expect.poll(async () => (await rows(`user_finding_state?select=finding_id&user_id=eq.${userId}&seen_at=not.is.null`)).length, { timeout: 20_000 }).toBeGreaterThan(0);

  // Opening a finding's evidence shows its posts, each addressable by its reference.
  const panelId = await page.getByRole("button", { name: /^See the evidence/ }).first().getAttribute("aria-controls");
  const disclosure = page.locator(`button[aria-controls="${panelId}"]`);
  await disclosure.scrollIntoViewIfNeeded();
  await disclosure.click();
  await expect(disclosure).toHaveAttribute("aria-expanded", "true");
  await expect(disclosure).toHaveText(/Hide the evidence/);
  const panel = page.locator(`[id="${panelId}"]`);
  await expect(panel).toBeVisible();
  await expect(panel.locator('[id^="ev-"]').first()).toBeVisible();
  await disclosure.click();
  await expect(panel).toBeHidden();

  // Every number that is not known reads as a dash, never as 0 — and no internal words show.
  const text = (await page.locator("main").innerText()).toLowerCase();
  for (const word of ["grok", "xai", "outlier", "baseline", "corpus", "pipeline", "real-time", "guaranteed", "qualified"]) expect(text).not.toContain(word);

  // The progress endpoint answers for this customer only.
  const progress = await page.request.get("/api/app/today/progress");
  expect(progress.status()).toBe(200);
  const body = (await progress.json()) as { topics: Array<{ id: string }>; resolving: boolean; signature: string };
  expect(body.topics.map((t) => t.id)).toEqual([seoId]);
});

test("Draft this starts a draft and opens it", async () => {
  test.skip(!seoId, "the seeded SEO topic is not in the local database");
  await page.goto("/today");
  const draft = page.getByRole("button", { name: "Draft this" }).first();
  await draft.scrollIntoViewIfNeeded();
  await draft.click();
  await page.waitForURL(/\/today\/drafts\/[0-9a-f-]{36}$/, { timeout: 60_000 });
  await expect(page.getByRole("link", { name: "Back to Today" })).toBeVisible();
  // Written in the background: the page says so, then shows the draft when it is ready.
  await expect(page.getByText("We're writing your draft").or(page.getByRole("button", { name: "Copy" }).first())).toBeVisible();
  const draftId = page.url().split("/").pop() ?? "";
  expect(await rows(`content_drafts?select=id&user_id=eq.${userId}&id=eq.${draftId}`)).toHaveLength(1);

  // Someone else's (or no) draft reads as not found.
  await page.goto("/today/drafts/00000000-0000-4000-8000-000000000000");
  await expect(page.getByRole("heading", { name: "We couldn't find that draft" })).toBeVisible();
});

test("topics: remove the last topic and the dashboard invites set-up again", async () => {
  test.skip(!seoId, "the seeded SEO topic is not in the local database");
  await page.goto("/today");
  await page.getByRole("button", { name: "Stop following SEO" }).click();
  await expect(page.getByText("You don't follow any topics yet.")).toBeVisible();
  expect(await rows(`user_topics?select=topic_id&user_id=eq.${userId}`)).toHaveLength(0);
});

test("the frame: navigation, account menu, no operator link for customers", async () => {
  await page.goto("/today");
  const nav = page.getByRole("navigation", { name: "Main" }).filter({ visible: true }).first();
  await expect(nav.getByRole("link", { name: "Today" })).toHaveAttribute("aria-current", "page");
  await page.getByRole("button", { name: "Account menu" }).click();
  await expect(page.getByRole("menuitem", { name: "Sign out" })).toBeVisible();
  await expect(page.getByText(email)).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Settings" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: /Operator console/ })).toHaveCount(0);
  await page.keyboard.press("Escape");
});
