/**
 * The Research workspace (/research and /research/[id]) in a real browser against the running app,
 * the local database and the demo search provider.
 *
 *   npx playwright test tests/e2e/research.spec.ts
 *
 * Each run creates its own confirmed accounts (@example.test addresses) through the local auth
 * admin API and deletes them, their jobs and their rate-limit rows afterwards; conversations,
 * reports, drafts and share links hang off the account and go with it. Research runs on the demo
 * provider (the dev server's INTEL_FAKE_PROVIDER), so nothing external is called; the posts it
 * "finds" are demo posts in the shared library, as with `scripts/live/research.ts`.
 *
 * A few states that are slow or rare to reach naturally (research in progress, a failed run, a
 * used-up allowance) are set up by editing this run's own rows through the local service API.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test, type Browser, type BrowserContext, type Page, type TestInfo } from "@playwright/test";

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

async function patch(path: string, body: Record<string, unknown>): Promise<void> {
  await rest(path, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify(body) });
}

async function createAccount(email: string, password: string): Promise<string> {
  const response = await fetch(`${SUPABASE_URL}/auth/v1/admin/users`, { method: "POST", headers: ADMIN, body: JSON.stringify({ email, password, email_confirm: true }) });
  const body = (await response.json()) as { id?: string };
  if (!response.ok || !body.id) throw new Error(`create account: ${response.status}`);
  await rest("profiles", { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ user_id: body.id, timezone: "America/New_York" }) });
  // No "research ready" emails for test accounts.
  await rest("email_preferences", { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ user_id: body.id, research_complete: false }) });
  return body.id;
}

async function deleteAccount(userId: string): Promise<void> {
  // Jobs and rate-limit rows are not tied to the account by a foreign key: remove this account's own.
  await rest(`jobs?user_id=eq.${userId}`, { method: "DELETE" }).catch(() => undefined);
  await rest(`rate_limits?bucket=like.*${userId}*`, { method: "DELETE" }).catch(() => undefined);
  await fetch(`${SUPABASE_URL}/auth/v1/admin/users/${userId}`, { method: "DELETE", headers: ADMIN });
}

function uniqueEmail(key: string): string {
  return `${key}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}@example.test`;
}

async function deviceContext(browser: Browser, testInfo: TestInfo): Promise<BrowserContext> {
  const { viewport, userAgent, deviceScaleFactor, isMobile, hasTouch, baseURL } = testInfo.project.use;
  return browser.newContext({ viewport, userAgent, deviceScaleFactor, isMobile, hasTouch, baseURL });
}

/**
 * Sign in through /login. Password sign-ins have an app-wide per-minute cap that other test runs
 * on the same server share; when it is reached the form says so, and this waits out the minute.
 */
async function signIn(page: Page, email: string, password: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    await page.goto("/login");
    await page.locator("#signin-email").fill(email);
    await page.locator("#signin-password").fill(password);
    await page.getByRole("button", { name: "Sign in" }).click();
    const busy = page.getByText("We're busy, please try again in a minute.");
    const outcome = await Promise.race([
      page
        .waitForURL((url) => url.pathname !== "/login", { timeout: 60_000, waitUntil: "commit" })
        .then(() => "in" as const)
        .catch(() => "stuck" as const),
      busy
        .waitFor({ timeout: 60_000 })
        .then(() => "busy" as const)
        .catch(() => "stuck" as const),
    ]);
    if (outcome === "in") return;
    if (outcome === "stuck" || attempt >= 3) throw new Error(`sign-in did not complete (${outcome})`);
    await page.waitForTimeout(61_000);
  }
}

/* ------------------------------------------------------------------------------------------------
 * The run
 * ---------------------------------------------------------------------------------------------- */

test.describe.configure({ mode: "serial" });
test.skip(!LOCAL || SERVICE_KEY === "", "needs the local Supabase stack and its service key in .env.local");

const PASSWORD = "Plain-Test-Password-42";
const QUESTION = "Which hooks are working for fitness coaches on X this month?";
const UUID_PATH = /\/research\/([0-9a-f-]{36})$/;
// Words that must never reach a customer (common.md, customer-facing wording).
const INTERNAL = /\b(grok|xai|outlier|baseline|pipeline|queue|worker|corpus|ingest|qualified|unqualified|targets_met|round_limit|diminishing_returns)\b/i;

let email = "";
let userId = "";
let context: BrowserContext;
let page: Page;
let sessionId = "";
let runId = "";

test.beforeAll(async ({ browser }, testInfo) => {
  email = uniqueEmail("research");
  userId = await createAccount(email, PASSWORD);
  context = await deviceContext(browser, testInfo);
  page = await context.newPage();
});

test.afterAll(async () => {
  await context?.close();
  if (userId) await deleteAccount(userId);
});

async function open(path: string): Promise<void> {
  await page.goto(path);
  await page.waitForLoadState("networkidle");
}

async function waitForReport(target: Page = page): Promise<void> {
  await expect(target.getByRole("heading", { name: "The answer" }).last()).toBeVisible({ timeout: 80_000 });
}

test("signed-out visitors are sent to sign in, and the status endpoint refuses them", async ({ page: visitor, request }) => {
  await visitor.goto("/research");
  await expect(visitor).toHaveURL(/\/login\?next=%2Fresearch$/);
  await visitor.goto("/research/00000000-0000-4000-8000-000000000000");
  await expect(visitor).toHaveURL(/\/login\?next=%2Fresearch%2F00000000-0000-4000-8000-000000000000$/);

  const status = await request.get("/api/app/research/00000000-0000-4000-8000-000000000000");
  expect(status.status()).toBe(401);
  expect(status.headers()["cache-control"]).toContain("no-store");
});

test("the composer: depths with timings, examples, platforms, allowance and an empty list", async () => {
  test.setTimeout(240_000); // includes the first sign-in
  await signIn(page, email, PASSWORD);
  await open("/research");
  await expect(page.getByRole("heading", { name: "Research", level: 1 })).toBeVisible();

  const question = page.getByLabel("What do you want to find out?");
  await expect(question).toBeVisible();
  for (const depth of ["Quick look", "Standard", "Deep dive"]) await expect(page.getByLabel(new RegExp(depth))).toBeVisible();
  await expect(page.getByText(/Usually about 5 minutes/)).toBeVisible();
  await expect(page.getByLabel(/Standard/)).toBeChecked();

  // Platforms: X is live; the others are shown and cannot be chosen.
  await expect(page.getByLabel(/^X/)).toBeChecked();
  for (const name of ["Instagram", "TikTok", "YouTube", "Facebook"]) await expect(page.getByLabel(new RegExp(`^${name}`))).toBeDisabled();
  await expect(page.getByText("In development").first()).toBeVisible();

  // Allowance in plain words, and the empty list.
  await expect(page.getByText(/You can start 8 more research questions today/)).toBeVisible();
  await expect(page.getByRole("heading", { name: "No research yet" })).toBeVisible();

  // An example fills the question; too short a question cannot be sent.
  await question.fill("ab");
  await expect(page.getByRole("button", { name: "Start research" })).toBeDisabled();
  await page.getByRole("button", { name: QUESTION }).click();
  await expect(question).toHaveValue(QUESTION);
  await expect(page.getByRole("button", { name: "Start research" })).toBeEnabled();

  expect(await page.locator("main").innerText()).not.toMatch(INTERNAL);
});

test("a link that is not a post on X is refused with a plain reason", async () => {
  await open("/research");
  await page.getByLabel("Link to a post on X").fill("https://example.com/not-a-post");
  await page.getByRole("button", { name: "Investigate post" }).click();
  await expect(page.getByText("That link isn't a post on X. Paste the link to a single post.")).toBeVisible();
  await expect(page.getByLabel("Link to a post on X")).toHaveValue("https://example.com/not-a-post");
});

test("starting research opens the conversation and the report appears without a reload", async () => {
  await open("/research");
  await page.getByLabel("What do you want to find out?").fill(QUESTION);
  await page.getByLabel(/Quick look/).check();
  await page.getByRole("button", { name: "Start research" }).click();
  await page.waitForURL(UUID_PATH, { timeout: 60_000 });
  sessionId = UUID_PATH.exec(new URL(page.url()).pathname)?.[1] ?? "";
  expect(sessionId).not.toBe("");
  await page.evaluate(() => {
    (window as unknown as { __stay: number }).__stay = 1;
  });

  await expect(page.getByText("You asked")).toBeVisible();
  await waitForReport();
  // The page followed the research by itself: no navigation happened.
  expect(await page.evaluate(() => (window as unknown as { __stay?: number }).__stay)).toBe(1);

  const runs = await rows<{ id: string; status: string }>(`research_runs?select=id,status&session_id=eq.${sessionId}`);
  expect(runs).toHaveLength(1);
  runId = runs[0].id;
  expect(["complete", "partial"]).toContain(runs[0].status);
});

test("the report: answer first, sections, evidence grouped by class with how we know", async () => {
  await open(`/research/${sessionId}`);
  const main = page.locator("main");
  await expect(main.getByRole("heading", { name: "The answer" })).toBeVisible();
  await expect(main.getByRole("heading", { name: "Key findings" })).toBeVisible();
  await expect(main.getByRole("heading", { name: "The posts behind this" })).toBeVisible();
  await expect(main.getByRole("heading", { name: /^Breakouts/ })).toBeVisible();
  await expect(main.getByText(/Evidence strength|Strong evidence|Moderate evidence|Limited evidence/).first()).toBeVisible();
  await expect(main.getByText("How we know").first()).toBeVisible();
  await expect(main.getByText(/not affiliated with X Corp/).first()).toBeVisible();
  await expect(main.getByText("Low reach")).toHaveCount(0);

  // A reference in the answer jumps to its post in this report.
  const chip = main.locator('a[href^="#evidence-"]').first();
  const href = (await chip.getAttribute("href")) ?? "";
  expect(href).toMatch(/^#evidence-r[0-9a-f]{8}-P\d+$/);
  await chip.click();
  await expect(page).toHaveURL(new RegExp(`${href}$`));
  await expect(page.locator(href)).toBeInViewport();

  // The steps behind it, folded away.
  await main.getByText("How we did this research").click();
  await expect(main.getByText("Understanding your question")).toBeVisible();
  await expect(main.getByText("Writing your report")).toBeVisible();

  expect(await main.innerText()).not.toMatch(INTERNAL);
});

test("Save and Share: explicit actions, a working public link that can be turned off", async ({ browser }) => {
  await open(`/research/${sessionId}`);
  const save = page.getByRole("button", { name: "Save", exact: true }).first();
  await save.click();
  await expect(page.getByRole("button", { name: "Saved", exact: true }).first()).toHaveAttribute("aria-pressed", "true");
  await expect.poll(async () => (await rows<{ is_saved: boolean }>(`research_sessions?select=is_saved&id=eq.${sessionId}`))[0]?.is_saved).toBe(true);

  await page.getByRole("button", { name: "Share" }).click();
  await page.getByRole("button", { name: "Create link" }).click();
  const link = page.getByLabel("Public link");
  await expect(link).toHaveValue(/\/r\/[A-Za-z0-9_-]+$/);
  const shared = new URL(await link.inputValue()).pathname;
  await expect(page.getByRole("button", { name: "Copy link" })).toBeVisible();

  const visitor = await browser.newContext();
  const visitorPage = await visitor.newPage();
  await visitorPage.goto(new URL(shared, page.url()).toString());
  await expect(visitorPage.getByText("Shared research")).toBeVisible();
  // The question itself stays private.
  await expect(visitorPage.getByText("You asked")).toHaveCount(0);

  await page.getByRole("button", { name: "Turn off link" }).click();
  await expect(page.getByText(/The link is off/)).toBeVisible();
  await page.getByRole("button", { name: "Done" }).click();
  await visitorPage.reload();
  await expect(visitorPage.getByText("Shared research")).toHaveCount(0);
  await visitor.close();

  await page.getByRole("button", { name: "Saved", exact: true }).first().click();
  await expect.poll(async () => (await rows<{ is_saved: boolean }>(`research_sessions?select=is_saved&id=eq.${sessionId}`))[0]?.is_saved).toBe(false);
});

test("a suggested follow-up fills the composer and is answered on the page", async () => {
  await open(`/research/${sessionId}`);
  const suggestions = page.locator("section", { has: page.getByRole("heading", { name: "Suggested follow-ups" }) }).getByRole("button");
  await expect(suggestions.first()).toBeVisible();
  const text = (await suggestions.first().innerText()).trim();
  await suggestions.first().click();
  await expect(page.getByLabel("Your follow-up question")).toHaveValue(text);
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.locator("main").getByText(text, { exact: true }).last()).toBeVisible();
  await expect(page.locator("section[aria-label=Answer]").first()).toBeVisible({ timeout: 80_000 });
});

test("content from the report: drafts with copy buttons and the posts they draw on", async () => {
  await open(`/research/${sessionId}`);
  await page.getByRole("tab", { name: "Create content" }).click();
  await page.getByLabel("What to create").selectOption("hooks");
  await page.getByLabel(/Anything we should know/).fill("I coach busy parents.");
  await page.getByRole("button", { name: "Create", exact: true }).click();
  await expect(page.getByRole("button", { name: "Copy", exact: true }).first()).toBeVisible({ timeout: 80_000 });
  await expect(page.getByText(/Check every claim before you post/)).toBeVisible();
  await expect(page.getByText("The posts it draws on")).toBeVisible();
});

test("progress lines update in place while research runs, then the report replaces them", async () => {
  const [before] = await rows<{ status: string; phase: string; round: number; progress: unknown; completed_at: string | null }>(
    `research_runs?select=status,phase,round,progress,completed_at&id=eq.${runId}`,
  );
  const at = new Date().toISOString();
  const understand = { key: "understand", label: "Understanding your question", status: "done", detail: "Hooks for fitness coaches", at };
  const search = { key: "search:1", label: "Searching X from 2 angles", status: "active", detail: null, at };
  const angle = { key: "angle:1:a", label: "Fitness coach posts that performed strongly", status: "done", detail: "11 posts", at };
  try {
    await patch(`research_runs?id=eq.${runId}`, { status: "running", phase: "searching", round: 1, progress: [understand, search, angle], heartbeat_at: at, completed_at: null });
    await open(`/research/${sessionId}`);
    await expect(page.getByText("Researching now")).toBeVisible();
    await expect(page.getByText("Searching X from 2 angles")).toBeVisible();
    await expect(page.getByText("1 of 1 searched")).toBeVisible();
    await expect(page.getByRole("button", { name: "Send" })).toBeDisabled();
    await page.evaluate(() => {
      (window as unknown as { __stay: number }).__stay = 2;
    });

    const read = { key: "read:1", label: "Reading 22 posts to check they are really about fitness hooks", status: "active", detail: null, at: new Date().toISOString() };
    await patch(`research_runs?id=eq.${runId}`, { phase: "evaluating", progress: [understand, { ...search, status: "done", detail: "2 searched" }, angle, read], heartbeat_at: new Date().toISOString() });
    await expect(page.getByText("Reading 22 posts to check they are really about fitness hooks")).toBeVisible({ timeout: 20_000 });
    expect(await page.evaluate(() => (window as unknown as { __stay?: number }).__stay)).toBe(2);
  } finally {
    await patch(`research_runs?id=eq.${runId}`, { status: before.status, phase: before.phase, round: before.round, progress: before.progress, completed_at: before.completed_at });
  }
  await waitForReport();
  expect(await page.evaluate(() => (window as unknown as { __stay?: number }).__stay)).toBe(2);
});

test("research in progress can be stopped, and says so", async () => {
  const [before] = await rows<{ status: string; phase: string; progress: unknown; completed_at: string | null }>(
    `research_runs?select=status,phase,progress,completed_at&id=eq.${runId}`,
  );
  const at = new Date().toISOString();
  try {
    await patch(`research_runs?id=eq.${runId}`, {
      status: "running",
      phase: "verifying",
      progress: [{ key: "verify:1", label: "Comparing with each creator's usual results", status: "active", detail: "2 creators", at }],
      heartbeat_at: at,
      completed_at: null,
    });
    await open(`/research/${sessionId}`);
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    await page.getByRole("button", { name: "Stop research" }).click();
    await expect(page.getByText("You stopped this research")).toBeVisible();
    await expect(page.getByRole("button", { name: "Start it again" })).toBeVisible();
    expect((await rows<{ status: string }>(`research_runs?select=status&id=eq.${runId}`))[0]?.status).toBe("cancelled");
  } finally {
    await patch(`research_runs?id=eq.${runId}`, { status: before.status, phase: before.phase, progress: before.progress, completed_at: before.completed_at });
  }
  await open(`/research/${sessionId}`);
  await waitForReport();
});

test("a partial report says it rests on less evidence and offers a deeper look", async () => {
  const [before] = await rows<{ status: string }>(`research_runs?select=status&id=eq.${runId}`);
  await patch(`research_runs?id=eq.${runId}`, { status: "partial" });
  try {
    await open(`/research/${sessionId}`);
    await expect(page.getByText("This report rests on less evidence than we aim for")).toBeVisible();
    await expect(page.getByRole("button", { name: "Try a deep dive" })).toBeVisible();
    await page.getByRole("button", { name: "Ask a narrower question" }).click();
    await expect(page.getByLabel("Your follow-up question")).toHaveValue(QUESTION);
  } finally {
    await patch(`research_runs?id=eq.${runId}`, { status: before.status });
  }
});

test("failed research explains what happened and can be tried again", async () => {
  const [before] = await rows<{ status: string; error: unknown }>(`research_runs?select=status,error&id=eq.${runId}`);
  await patch(`research_runs?id=eq.${runId}`, { status: "failed", error: { code: "failed", message: "We couldn't finish this research. Please try again in a few minutes." } });
  try {
    await open(`/research/${sessionId}`);
    await expect(page.getByText("This research didn't finish")).toBeVisible();
    await expect(page.getByText("We couldn't finish this research. Please try again in a few minutes.")).toBeVisible();
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.getByText("Researching now").or(page.getByRole("heading", { name: "The answer" })).first()).toBeVisible({ timeout: 30_000 });
    await expect.poll(async () => (await rows<{ id: string }>(`research_runs?select=id&session_id=eq.${sessionId}`)).length).toBe(2);
    await waitForReport();
  } finally {
    await patch(`research_runs?id=eq.${runId}`, { status: before.status, error: before.error });
  }
});

test("investigate a post: the link is filled in from evidence and becomes its own research", async () => {
  await open(`/research/${sessionId}`);
  const investigate = page.getByRole("link", { name: /Investigate/ }).first();
  const href = (await investigate.getAttribute("href")) ?? "";
  expect(href).toMatch(/^\/research\?post=/);
  await open(href);
  const field = page.getByLabel("Link to a post on X");
  await expect(field).toHaveValue(/^https:\/\/x\.com\/[^/]+\/status\/\d+$/);
  await page.getByRole("button", { name: "Investigate post" }).click();
  await page.waitForURL(UUID_PATH, { timeout: 60_000 });
  expect(page.url()).not.toContain(sessionId);
  await expect(page.getByRole("link", { name: /The post you asked about/ })).toBeVisible();
  await waitForReport();
});

test("allowance used up: a clear message with when it comes back, and nothing to press", async () => {
  const day = 86_400_000;
  const window = new Date(Math.floor(Date.now() / day) * day).toISOString();
  const bucket = `usage:research:user:${userId}`;
  const [before] = await rows<{ count: number }>(`rate_limits?select=count&bucket=eq.${encodeURIComponent(bucket)}&window_start=eq.${encodeURIComponent(window)}`);
  await rest("rate_limits?on_conflict=bucket,window_start", {
    method: "POST",
    headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify({ bucket, window_start: window, count: 1000 }),
  });
  try {
    await open("/research");
    await expect(page.getByRole("status").filter({ hasText: /You have used today's 8 research questions\. They come back at midnight UTC, in about/ })).toBeVisible();
    await expect(page.getByText(/You can start new research again in about/)).toBeVisible();
    await page.getByLabel("What do you want to find out?").fill(QUESTION);
    await expect(page.getByRole("button", { name: "Start research" })).toBeDisabled();
    await expect(page.getByRole("button", { name: "Investigate post" })).toBeDisabled();
  } finally {
    await patch(`rate_limits?bucket=eq.${encodeURIComponent(bucket)}&window_start=eq.${encodeURIComponent(window)}`, { count: before?.count ?? 0 });
  }
});

test("someone else's research reads as not found, on the page and the status endpoint", async ({ browser }, testInfo) => {
  test.setTimeout(240_000); // a second sign-in may have to wait out the app-wide per-minute cap
  const otherEmail = uniqueEmail("research-other");
  const otherId = await createAccount(otherEmail, PASSWORD);
  const other = await deviceContext(browser, testInfo);
  try {
    const otherPage = await other.newPage();
    await signIn(otherPage, otherEmail, PASSWORD);
    await otherPage.goto(`/research/${sessionId}`);
    await expect(otherPage.getByRole("heading", { name: "We couldn't find that research" })).toBeVisible();
    await expect(otherPage.getByText(QUESTION)).toHaveCount(0);
    const status = await otherPage.request.get(`/api/app/research/${sessionId}`);
    expect(status.status()).toBe(404);
    const mine = await page.request.get(`/api/app/research/${sessionId}`);
    expect(mine.status()).toBe(200);
    const body = (await mine.json()) as { active?: unknown; signature?: unknown };
    expect(typeof body.active).toBe("boolean");
    expect(typeof body.signature).toBe("string");
  } finally {
    await other.close();
    await deleteAccount(otherId);
  }
});

test("past research is listed with its status, and can be deleted from the list and from inside", async () => {
  await open("/research");
  const list = page.locator("aside", { has: page.getByRole("heading", { name: "Your research" }) });
  await expect(list.getByRole("link", { name: QUESTION })).toBeVisible();
  await expect(list.getByText("Ready").first()).toBeVisible();
  const items = list.locator("li");
  expect(await items.count()).toBe(2);

  // From the list: the investigation started from a post.
  const investigation = items.filter({ hasNot: page.getByRole("link", { name: QUESTION }) });
  await investigation.getByRole("button", { name: /Delete/ }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Delete", exact: true }).click();
  await expect(items).toHaveCount(1);

  // From inside the conversation: back to the list afterwards.
  await open(`/research/${sessionId}`);
  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Delete research" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Delete", exact: true }).click();
  await page.waitForURL(/\/research$/, { timeout: 30_000 });
  await expect(page.getByRole("heading", { name: "No research yet" })).toBeVisible();
  expect(await rows<{ id: string }>(`research_sessions?select=id&user_id=eq.${userId}`)).toHaveLength(0);
});
