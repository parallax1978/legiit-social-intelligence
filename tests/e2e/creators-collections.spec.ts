/**
 * Creator reports, the creator page, the rankings, Saved and Watchlists, in a real browser against
 * the running app (demo provider) and the local database.
 *
 *   npx playwright test tests/e2e/creators-collections.spec.ts
 *
 * Each run creates its own confirmed account (an @example.test address) through the local auth
 * admin API and asks for a report on its own made-up handle (`cc` + random letters), so nothing
 * shared is touched. Afterwards it deletes that creator (its posts, reports and ranking rows go
 * with it), the one post it saved by link, its jobs and rate-limit rows, and the account (its
 * saved items and watchlists go with it).
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test, type BrowserContext, type Locator, type Page } from "@playwright/test";

/* ------------------------------------------------------------------------------------------------
 * Local helpers (local Supabase only)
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
const DEMO = (process.env.INTEL_FAKE_PROVIDER ?? ENV.INTEL_FAKE_PROVIDER ?? "") !== "";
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
  // The profile exists before the first sign-in, as it does after a real sign-up (and onboarding is
  // behind it), so this sign-in does not count against the hourly limit on new accounts.
  await rest("profiles", { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ user_id: body.id, timezone: "America/New_York", onboarding_status: "skipped" }) });
  await rest("email_preferences", { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ user_id: body.id }) });
  return body.id;
}

async function cleanUp(userId: string, handle: string, savedPostId: string): Promise<void> {
  // The made-up creator and everything hanging off it (posts, reports, ranking rows).
  await rest(`creators?platform=eq.x&handle_lower=eq.${handle}`, { method: "DELETE" }).catch(() => undefined);
  // The post saved by link is read under a shared demo author: remove only that post.
  await rest(`posts?platform=eq.x&platform_post_id=eq.${savedPostId}`, { method: "DELETE" }).catch(() => undefined);
  if (!userId) return;
  await rest(`jobs?user_id=eq.${userId}`, { method: "DELETE" }).catch(() => undefined);
  await rest(`rate_limits?bucket=like.*${userId}*`, { method: "DELETE" }).catch(() => undefined);
  await fetch(`${SUPABASE_URL}/auth/v1/admin/users/${userId}`, { method: "DELETE", headers: ADMIN });
}

/** A post id on X (a snowflake) for a moment a day or two ago, unique to this run. */
function recentPostId(): string {
  const ms = Date.now() - 36 * 3_600_000 - Math.floor(Math.random() * 12 * 3_600_000);
  const id = (BigInt(ms - 1_288_834_974_657) << BigInt(22)) | BigInt(Math.floor(Math.random() * 4_000_000));
  return id.toString();
}

function randomLetters(n: number): string {
  let out = "";
  while (out.length < n) out += Math.random().toString(36).slice(2);
  return out.slice(0, n).replace(/[^a-z0-9]/g, "x");
}

/**
 * The visible match. The app keeps the page the customer came from mounted but hidden for a quick
 * way back, so text can be in the document twice; only the shown copy counts.
 */
function shown(locator: Locator): Locator {
  return locator.filter({ visible: true }).first();
}

/**
 * Clicks once React has taken the element over. Pages stream in, and a click on markup that is not
 * live yet can be lost, so wait for React's handle on the element first.
 */
async function press(locator: Locator): Promise<void> {
  await expect
    .poll(() => locator.evaluate((el) => Object.keys(el).some((key) => key.startsWith("__reactProps$"))), { timeout: 30_000 })
    .toBe(true);
  await locator.click();
}

/* ------------------------------------------------------------------------------------------------
 * The run
 * ---------------------------------------------------------------------------------------------- */

test.describe.configure({ mode: "serial" });
test.skip(!LOCAL || SERVICE_KEY === "", "needs the local Supabase stack and its service key in .env.local");
test.skip(!DEMO, "needs the demo provider (INTEL_FAKE_PROVIDER) so reports and reads stay local");

const PASSWORD = "Plain-Test-Password-42";
let email = "";
let userId = "";
let handle = "";
let savedPostId = "";
let context: BrowserContext;
let page: Page;

test.beforeAll(async ({ browser }, testInfo) => {
  const key = randomLetters(10);
  email = `cc-${key}@example.test`;
  handle = `cc${randomLetters(10)}`;
  savedPostId = recentPostId();
  userId = await createAccount(email, PASSWORD);
  const { viewport, userAgent, deviceScaleFactor, isMobile, hasTouch, baseURL } = testInfo.project.use;
  context = await browser.newContext({ viewport, userAgent, deviceScaleFactor, isMobile, hasTouch, baseURL });
  page = await context.newPage();
});

test.afterAll(async () => {
  await context?.close();
  await cleanUp(userId, handle, savedPostId);
});

test("visitors see the rankings and no page for an account without one", async () => {
  await page.goto("/rankings");
  await expect(shown(page.getByRole("heading", { level: 1 }))).toContainText("usual results");
  await expect(shown(page.getByText("Only creators who chose to join are listed."))).toBeVisible();
  await expect(shown(page.getByRole("link", { name: "Sign in to join" }))).toBeVisible();

  await page.goto(`/creators/${handle}`);
  await expect(shown(page.getByText("There's no public page for this account"))).toBeVisible();
  await expect(page.locator('meta[name="robots"]').first()).toHaveAttribute("content", /noindex/);
});

test("signs in", async () => {
  // Password sign-ins are limited per minute for the whole server, other test runs included: when
  // the answer is "busy" or "too many attempts", wait and try again.
  test.setTimeout(600_000);
  const refused = shown(page.getByText(/We're busy|Too many attempts/));
  for (let attempt = 1; ; attempt++) {
    await page.goto("/login");
    await page.locator("#signin-email").fill(email);
    await page.locator("#signin-password").fill(PASSWORD);
    await press(shown(page.getByRole("button", { name: "Sign in" })));
    const outcome = await Promise.race([
      page.waitForURL((url) => url.pathname !== "/login", { timeout: 45_000 }).then(
        () => "signed in",
        () => "no answer",
      ),
      refused.waitFor({ timeout: 45_000 }).then(
        () => "refused",
        () => "no answer",
      ),
    ]);
    if (outcome === "signed in") return;
    expect(attempt, `sign-in still ${outcome} after ${attempt} attempts`).toBeLessThan(8);
    await page.waitForTimeout(60_000);
  }
});

test("asks for a report on any handle and shows it when ready", async () => {
  await page.goto("/creators");
  await expect(shown(page.getByRole("heading", { name: "Creator reports", level: 1 }))).toBeVisible();
  await expect(shown(page.getByText("Facebook · In development"))).toBeVisible();
  await expect(shown(page.getByText("No reports yet"))).toBeVisible();

  // Not a handle: the field says what to enter, nothing is started.
  await shown(page.getByLabel("X account")).fill("not a handle!!");
  await press(shown(page.getByRole("button", { name: "Get report" })));
  await expect(shown(page.getByText("Enter an X handle such as @name"))).toBeVisible();

  await shown(page.getByLabel("X account")).fill(`https://x.com/${handle.toUpperCase()}`);
  await press(shown(page.getByRole("button", { name: "Get report" })));
  await page.waitForURL(new RegExp(`/creators/${handle}$`), { timeout: 60_000 });

  // Progress while it is prepared, then the report itself (the page reloads its data when done).
  await expect(shown(page.getByText("How the grade is made up"))).toBeVisible({ timeout: 150_000 });
  await expect(shown(page.getByText("Entering a handle does not claim ownership of the account."))).toBeVisible();
  await expect(shown(page.getByText("Usual views", { exact: true }))).toBeVisible();
  await expect(shown(page.getByText("Breakout rate", { exact: true }))).toBeVisible();
  await expect(shown(page.getByRole("heading", { name: "Our interpretation" }))).toBeVisible();
  await expect(shown(page.getByRole("heading", { name: "Limitations" }))).toBeVisible();
  await expect(shown(page.getByRole("heading", { name: "Tracked history" }))).toBeVisible();
  // Freshly made: no newer report can be asked for yet.
  await expect(shown(page.getByText(/Up to date\. You can ask for a newer report from/))).toBeVisible();

  // The list of the customer's reports.
  await page.goto("/creators");
  await expect(shown(page.getByRole("link", { name: new RegExp(`@${handle}`) }))).toBeVisible();
});

test("the status endpoint answers only for the customer's own report", async () => {
  const reports = await rows<{ id: string; status: string }>(`creator_reports?select=id,status&requested_by=eq.${userId}&handle=ilike.${handle}`);
  expect(reports.length).toBeGreaterThan(0);
  const own = await page.request.get(`/api/app/creators/reports/${reports[0].id}`);
  expect(own.status()).toBe(200);
  const body = (await own.json()) as { status: string; handle: string };
  expect(body.status).toBe("complete");
  expect(body.handle.toLowerCase()).toBe(handle);
  const other = await page.request.get("/api/app/creators/reports/00000000-0000-4000-8000-000000000000");
  expect(other.status()).toBe(404);
});

test("watches the creator and manages the watchlist", async () => {
  await page.goto(`/creators/${handle}`);
  await press(shown(page.getByRole("button", { name: `Watch @${handle}` })));
  await expect(shown(page.getByText(`@${handle} is on your watchlist “Creators I watch”.`))).toBeVisible();
  await shown(page.getByRole("link", { name: "Open the watchlist" })).click();
  await page.waitForURL(/\/watchlists\/[0-9a-f-]{36}$/);
  await expect(shown(page.getByRole("heading", { name: "Creators I watch", level: 1 }))).toBeVisible();
  await expect(shown(page.getByRole("link", { name: new RegExp(`@${handle}`) }))).toBeVisible();
  await expect(shown(page.getByRole("heading", { name: "Recent posts from these creators" }))).toBeVisible();

  await press(shown(page.getByRole("button", { name: "Rename" })));
  await shown(page.getByLabel("New name")).fill("Accounts to learn from");
  await press(shown(page.getByRole("button", { name: "Save name" })));
  await expect(shown(page.getByRole("heading", { name: "Accounts to learn from", level: 1 }))).toBeVisible();

  await press(shown(page.getByRole("button", { name: `Remove @${handle} from this watchlist` })));
  await expect(shown(page.getByText("No creators yet."))).toBeVisible();

  await page.goto("/watchlists");
  await expect(shown(page.getByRole("link", { name: /Accounts to learn from/ }))).toBeVisible();
});

test("saves a post from the report, edits its note and tags, and removes it", async () => {
  await page.goto(`/creators/${handle}`);
  await press(shown(page.getByRole("button", { name: "Save", exact: true })));
  // The button flips at once; it is usable again when the save has gone through.
  const savedButton = shown(page.getByRole("button", { name: "Saved", exact: true }));
  await expect(savedButton).toBeVisible();
  await expect(savedButton).toBeEnabled();
  await expect(savedButton).toHaveAttribute("aria-pressed", "true");

  await page.goto("/saved");
  await expect(shown(page.getByText("Post", { exact: true }))).toBeVisible();
  const item = shown(page.locator("article"));
  await press(item.getByRole("button", { name: /Add note or tags/ }));
  await item.getByLabel("Note").fill("Strong opening line");
  await item.getByLabel("Tags").fill("hooks, examples");
  await press(item.getByRole("button", { name: "Save changes" }));
  await expect(shown(page.getByText("Strong opening line"))).toBeVisible();
  await expect(shown(page.getByRole("link", { name: /#hooks/ }))).toBeVisible();

  // Filter by tag, then search.
  await shown(page.getByRole("link", { name: /#examples/ })).click();
  await expect(page).toHaveURL(/tag=examples/);
  await expect(shown(page.getByText("Strong opening line"))).toBeVisible();
  await page.goto("/saved?q=nothing-matches-this");
  await expect(shown(page.getByText("Nothing matches"))).toBeVisible();

  // Removing takes it out of the library straight away.
  await page.goto("/saved");
  await press(shown(page.locator("article")).getByRole("button", { name: /^Remove/ }));
  await press(shown(page.getByRole("button", { name: "Remove", exact: true })));
  await expect(shown(page.getByText("Nothing saved yet"))).toBeVisible();
});

test("saves any post by its link", async () => {
  await page.goto("/saved");
  await shown(page.getByText("Save a post from its link")).click();
  await shown(page.getByLabel("Link to a post on X")).fill("https://example.com/not-a-post");
  await press(shown(page.getByRole("button", { name: "Save post" })));
  await expect(shown(page.getByText(/Paste a link to a post on X/))).toBeVisible();

  await shown(page.getByLabel("Link to a post on X")).fill(`https://x.com/i/status/${savedPostId}`);
  await press(shown(page.getByRole("button", { name: "Save post" })));
  await expect(shown(page.getByText("Saved. It's at the top of your library."))).toBeVisible({ timeout: 60_000 });
  await expect(shown(page.locator("article"))).toContainText("Post");
});

test("gets a code for the rankings and says when the bio does not have it", async () => {
  await page.goto(`/rankings?handle=${handle}`);
  await expect(shown(page.getByLabel("Your X account"))).toHaveValue(handle);
  await press(shown(page.getByRole("button", { name: "Get my code" })));
  const code = shown(page.locator("code"));
  await expect(code).toHaveText(/^LI-[A-Z0-9]+$/);
  await press(shown(page.getByRole("button", { name: "Check bio" })));
  await expect(shown(page.getByText(/We didn't find LI-[A-Z0-9]+ in the bio of/))).toBeVisible({ timeout: 60_000 });
});
