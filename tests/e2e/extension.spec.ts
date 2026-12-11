/**
 * The browser extension, loaded unpacked into a real Chromium, against a stand-in for the
 * Legiit Intelligence API.
 *
 * Chromium resolves legiit-intelligence.vercel.app and x.com to a local HTTPS server (self-signed
 * certificate; nothing leaves this computer), so the extension runs exactly as installed: default
 * site address, host permission for that site only, no CORS. The popup is opened the way a click on
 * the toolbar button opens it (DevTools "Extensions.triggerAction"), which also grants activeTab.
 *
 *   npx playwright test tests/e2e/extension.spec.ts --project=desktop
 *
 * Screenshots for review are written to test-results/extension/.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type Browser, type BrowserContext, type CDPSession, type Page, chromium, expect, test } from "@playwright/test";

const EXTENSION_DIR = resolve(__dirname, "../../extension");
const SHOTS = resolve(__dirname, "../../test-results/extension");
const SITE = "https://legiit-intelligence.vercel.app";
const GOOD_KEY = "li_AbCd2345_abcdefghijkmnpqrstuvwxyz23456789";
const UNKNOWN_KEY = "li_ZzZz2345_abcdefghijkmnpqrstuvwxyz23456789";
const POST_ID = "1790000000000000000";
const SESSION_ID = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";

type Recorded = { method: string; path: string; authorization: string | null; cookie: string | null; client: string | null; body: unknown };

const recorded: Recorded[] = [];
let server: Server;
let chrome: ChildProcess;
let browser: Browser;
let context: BrowserContext;
let cdp: CDPSession;
let wsUrl: string;
let extensionId: string;
let workDir: string;

/* ------------------------------------------------------------------------------------------------
 * The stand-in API and pages
 * ---------------------------------------------------------------------------------------------- */

function json(res: import("node:http").ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

function startServer(cert: Buffer, key: Buffer): Promise<number> {
  server = createServer({ cert, key }, (req, res) => {
    const host = (req.headers.host ?? "").split(":")[0];
    const url = new URL(req.url ?? "/", `https://${host}`);
    let raw = "";
    req.on("data", (chunk: Buffer) => (raw += chunk.toString("utf8")));
    req.on("end", () => {
      if (host === "x.com") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end(`<!doctype html><title>X</title><p>A page on X: ${url.pathname}</p>`);
        return;
      }
      if (!url.pathname.startsWith("/api/v1/")) {
        res.writeHead(200, { "content-type": "text/html" });
        res.end(`<!doctype html><title>Legiit Intelligence</title><h1>App page ${url.pathname}</h1>`);
        return;
      }
      let body: unknown = null;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        body = raw;
      }
      recorded.push({
        method: req.method ?? "",
        path: url.pathname,
        authorization: req.headers.authorization ?? null,
        cookie: req.headers.cookie ?? null,
        client: (req.headers["x-legiit-client"] as string | undefined) ?? null,
        body,
      });
      if (req.headers.authorization !== `Bearer ${GOOD_KEY}`) {
        json(res, 401, { error: { code: "unauthorized", message: "That API key is not valid. Check that you copied the whole key." } });
        return;
      }
      const route = `${req.method} ${url.pathname}`;
      if (route === "GET /api/v1/me") {
        json(res, 200, {
          email: "owner@example.test",
          scopes: ["read", "research", "write"],
          allowances: [
            { kind: "research", limit: 5, used: 2, remaining: 3, reset_at: "2026-12-12T00:00:00.000Z" },
            { kind: "grades", limit: 3, used: 0, remaining: 3, reset_at: "2026-12-12T00:00:00.000Z" },
            { kind: "drafts", limit: null, used: 0, remaining: null, reset_at: "2026-12-12T00:00:00.000Z" },
          ],
        });
      } else if (route === "POST /api/v1/saved") {
        json(res, 201, { id: "saved-1", kind: "post" });
      } else if (route === "POST /api/v1/investigate") {
        json(res, 202, { session_id: SESSION_ID, run_id: "run-1" });
      } else if (route === "POST /api/v1/creators/reports") {
        const handle = (body as { handle?: string } | null)?.handle;
        if (handle === "limited_user") {
          json(res, 429, { error: { code: "allowance_reached", message: "You've used today's 3 creator reports. They reset at midnight UTC." } }, { "retry-after": "3600" });
        } else {
          json(res, 202, { report_id: "report-1" });
        }
      } else {
        json(res, 404, { error: { code: "not_found", message: "Not found." } });
      }
    });
  });
  return new Promise((done) => server.listen(0, "127.0.0.1", () => done((server.address() as AddressInfo).port)));
}

/* ------------------------------------------------------------------------------------------------
 * Chromium with the extension
 * ---------------------------------------------------------------------------------------------- */

async function launchChromium(port: number) {
  const args = [
    "--headless=new",
    "--no-sandbox",
    "--remote-debugging-port=0",
    `--user-data-dir=${join(workDir, "profile")}`,
    `--disable-extensions-except=${EXTENSION_DIR}`,
    `--load-extension=${EXTENSION_DIR}`,
    "--enable-unsafe-extension-debugging",
    `--host-resolver-rules=MAP legiit-intelligence.vercel.app 127.0.0.1:${port},MAP x.com 127.0.0.1:${port}`,
    "--ignore-certificate-errors",
    "--no-proxy-server",
    "--no-first-run",
    "--no-default-browser-check",
    "--window-size=1440,900",
    "about:blank",
  ];
  chrome = spawn(chromium.executablePath(), args, { stdio: ["ignore", "ignore", "pipe"] });
  wsUrl = await new Promise<string>((done, fail) => {
    let output = "";
    const timer = setTimeout(() => fail(new Error(`Chromium did not start: ${output}`)), 20_000);
    chrome.stderr?.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      const match = /DevTools listening on (ws:\S+)/.exec(output);
      if (match) {
        clearTimeout(timer);
        done(match[1]);
      }
    });
  });
  browser = await chromium.connectOverCDP(wsUrl);
  context = browser.contexts()[0];
  cdp = await browser.newBrowserCDPSession();
  const deadline = Date.now() + 15_000;
  while (!extensionId && Date.now() < deadline) {
    for (const worker of context.serviceWorkers()) {
      if (!worker.url().endsWith("/background.js")) continue;
      const name = await worker.evaluate(() => (globalThis as unknown as { chrome: { runtime: { getManifest(): { name: string } } } }).chrome.runtime.getManifest().name);
      if (name === "Legiit Intelligence") extensionId = new URL(worker.url()).host;
    }
    if (!extensionId) await new Promise((r) => setTimeout(r, 200));
  }
  expect(extensionId, "the extension's service worker").toBeTruthy();
}

function serviceWorker() {
  const worker = context.serviceWorkers().find((w) => w.url().startsWith(`chrome-extension://${extensionId}/`));
  if (!worker) throw new Error("service worker not found");
  return worker;
}

async function setStorage(values: Record<string, unknown>) {
  await serviceWorker().evaluate((v) => (globalThis as unknown as { chrome: { storage: { local: { set(v: unknown): Promise<void> } } } }).chrome.storage.local.set(v), values);
}

async function removeStorage(keys: string[]) {
  await serviceWorker().evaluate((k) => (globalThis as unknown as { chrome: { storage: { local: { remove(k: string[]): Promise<void> } } } }).chrome.storage.local.remove(k), keys);
}

/** Open a tab on an address and make it the active one. */
async function openTab(url: string): Promise<Page> {
  const page = await context.newPage();
  await page.goto(url);
  await page.bringToFront();
  return page;
}

/** Click the toolbar button for the active tab, as a person would, and return the popup page. */
async function openPopup(tabUrl: string): Promise<{ popup: Page; disconnect: () => Promise<void> }> {
  const { targetInfos } = (await cdp.send("Target.getTargets", { filter: [{}] } as never)) as unknown as {
    targetInfos: { targetId: string; type: string; url: string }[];
  };
  const tab = targetInfos.filter((t) => t.type === "tab" && t.url === tabUrl).pop();
  if (!tab) throw new Error(`no tab for ${tabUrl}`);
  await cdp.send("Extensions.triggerAction" as never, { id: extensionId, targetId: tab.targetId } as never);
  const popupUrl = `chrome-extension://${extensionId}/popup.html`;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    // Popups are separate windows: a fresh DevTools connection sees them.
    const viewer = await chromium.connectOverCDP(wsUrl);
    const popup = viewer.contexts()[0]?.pages().find((p) => p.url() === popupUrl);
    if (popup) {
      await popup.waitForLoadState("domcontentloaded");
      await expect(popup.locator("#view-loading")).toBeHidden();
      return { popup, disconnect: () => viewer.close() };
    }
    await viewer.close();
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("the popup did not open");
}

async function closePopup(popup: Page, disconnect: () => Promise<void>) {
  await popup.evaluate(() => window.close()).catch(() => undefined);
  await disconnect();
}

async function shoot(page: Page, name: string, colorScheme: "light" | "dark" = "light") {
  await page.emulateMedia({ colorScheme });
  // Colours fade over 150 ms when the theme changes; capture the settled state.
  await page.waitForTimeout(400);
  const path = join(SHOTS, `${name}-${colorScheme}.png`);
  // The popup is its own small window that sizes itself to its content: capture the whole body.
  // (Headless Chrome does not grow an open popup, so content added after it opened can appear
  // repeated below the original window height in the image; the height check in the tests is the
  // real check.)
  if (page.url().endsWith("/popup.html")) await page.locator("body").screenshot({ path });
  else await page.screenshot({ path, fullPage: true });
  await page.emulateMedia({ colorScheme: "light" });
  await page.waitForTimeout(200);
}

/** A tab whose address matches, once it has navigated there (tabs start out blank). */
async function waitForPage(matches: (url: string) => boolean, timeoutMs = 10_000): Promise<Page> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const page = context.pages().find((p) => matches(p.url()));
    if (page) return page;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("the expected tab did not open");
}

function apiCalls(path: string) {
  return recorded.filter((r) => r.path === path);
}

/* ------------------------------------------------------------------------------------------------
 * Tests
 * ---------------------------------------------------------------------------------------------- */

test.describe.configure({ mode: "serial" });

test.beforeAll(async ({}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "Browser extensions run in desktop Chromium only.");
  testInfo.setTimeout(90_000);
  workDir = mkdtempSync(join(tmpdir(), "legiit-extension-e2e-"));
  mkdirSync(SHOTS, { recursive: true });
  execFileSync("openssl", [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    join(workDir, "key.pem"),
    "-out",
    join(workDir, "cert.pem"),
    "-days",
    "2",
    "-subj",
    "/CN=legiit-intelligence.vercel.app",
    "-addext",
    "subjectAltName=DNS:legiit-intelligence.vercel.app,DNS:x.com",
  ], { stdio: "ignore" });
  const port = await startServer(readFileSync(join(workDir, "cert.pem")), readFileSync(join(workDir, "key.pem")));
  await launchChromium(port);
});

test.afterAll(async () => {
  try {
    if (cdp) await cdp.send("Browser.close").catch(() => undefined);
    if (browser) await browser.close().catch(() => undefined);
  } finally {
    if (chrome && chrome.exitCode === null) {
      await new Promise((r) => {
        const timer = setTimeout(r, 5000);
        chrome.once("exit", () => {
          clearTimeout(timer);
          r(undefined);
        });
      });
      // Only the Chromium this test started, and only if it did not close itself.
      if (chrome.exitCode === null) chrome.kill();
    }
    server?.close();
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  }
});

test("first install opens the settings page; connecting checks the key and shows the account and allowances", async () => {
  const optionsUrl = `chrome-extension://${extensionId}/options.html`;
  const options = await waitForPage((url) => url === optionsUrl);
  await options.setViewportSize({ width: 1440, height: 900 });
  await expect(options.getByRole("heading", { name: "Connect your account" })).toBeVisible();
  await expect(options.locator("#keys-link")).toHaveAttribute("href", `${SITE}/settings/developer-keys`);
  await shoot(options, "options-disconnected");

  // A malformed key is refused before anything is sent.
  await options.getByLabel("Extension key").fill("li_not-a-key");
  await options.getByRole("button", { name: "Connect" }).click();
  await expect(options.locator("#key-error")).toContainText("doesn't look like an extension key");
  expect(apiCalls("/api/v1/me")).toHaveLength(0);

  // A well-formed key the site does not know: the site's own message, and nothing stored.
  await options.getByLabel("Extension key").fill(UNKNOWN_KEY);
  await options.getByRole("button", { name: "Connect" }).click();
  await expect(options.locator("#key-error")).toContainText("That API key is not valid");
  await expect(options.locator("#connected-view")).toBeHidden();

  // The right key, pasted with a stray "Bearer" and spaces.
  await options.getByLabel("Extension key").fill(`  Bearer ${GOOD_KEY} `);
  await options.getByRole("button", { name: "Connect" }).click();
  await expect(options.locator("#connected-view")).toBeVisible();
  await expect(options.locator("#account-name")).toHaveText("owner@example.test");
  await expect(options.locator("#key-label")).toHaveText("li_AbCd2345…");
  await expect(options.locator("#allowance-list")).toContainText("Research");
  await expect(options.locator("#allowance-list")).toContainText("3 of 5 left today");
  await expect(options.locator("#allowance-list")).toContainText("No daily limit");
  await expect(options.locator("#connection-status")).toContainText("Connected.");
  await expect(options.getByText(GOOD_KEY.slice(12))).toHaveCount(0);

  const me = apiCalls("/api/v1/me").at(-1);
  expect(me).toMatchObject({ method: "GET", authorization: `Bearer ${GOOD_KEY}`, cookie: null, client: "extension/1.0.0" });

  const stored = await serviceWorker().evaluate(() =>
    (globalThis as unknown as { chrome: { storage: { local: { get(k: null): Promise<Record<string, unknown>> } } } }).chrome.storage.local.get(null),
  );
  expect(stored).toMatchObject({ apiKey: GOOD_KEY, keyBaseUrl: SITE });

  await shoot(options, "options-connected");
  await shoot(options, "options-connected", "dark");
  await options.setViewportSize({ width: 375, height: 800 });
  await shoot(options, "options-connected-375");
  await shoot(options, "options-connected-375", "dark");
  await options.setViewportSize({ width: 1440, height: 900 });

  // Test connection asks again.
  const before = apiCalls("/api/v1/me").length;
  await options.getByRole("button", { name: "Test connection" }).click();
  await expect(options.locator("#connection-status")).toContainText("The connection works.");
  expect(apiCalls("/api/v1/me").length).toBe(before + 1);
});

test("on a post: save, investigate with a question, and report on the creator", async () => {
  const postUrl = `https://x.com/NASA/status/${POST_ID}?s=20&t=share-token`;
  const tab = await openTab(postUrl);

  let { popup, disconnect } = await openPopup(postUrl);
  await expect(popup.locator("#post-title")).toHaveText("Post by @NASA");
  await expect(popup.locator("#report-from-post")).toHaveText("Report on @NASA");
  await expect(popup.locator("#account")).toHaveText("Connected as owner@example.test");
  await shoot(popup, "popup-post");
  await shoot(popup, "popup-post", "dark");

  await popup.getByRole("button", { name: "Save post" }).click();
  await expect(popup.locator("#result")).toContainText("Saved to your library.");
  await expect(popup.getByRole("button", { name: "Open Saved" })).toBeVisible();
  // Browsers show at most 600 px of a popup without scrolling.
  expect(await popup.evaluate(() => document.documentElement.scrollHeight)).toBeLessThanOrEqual(600);
  await shoot(popup, "popup-saved");
  const saved = apiCalls("/api/v1/saved").at(-1);
  // Only the canonical address: no share token, no numbers, no cookies.
  expect(saved).toMatchObject({ method: "POST", body: { post_url: `https://x.com/NASA/status/${POST_ID}` }, cookie: null, authorization: `Bearer ${GOOD_KEY}` });
  await closePopup(popup, disconnect);

  ({ popup, disconnect } = await openPopup(postUrl));
  await popup.getByText("Add a question (optional)").click();
  await popup.getByLabel("What do you want to know about this post?").fill("Would this format work for a fitness coach?");
  await popup.getByRole("button", { name: "Investigate this post" }).click();
  expect((await waitForPage((url) => url.startsWith(`${SITE}/research/`))).url()).toBe(`${SITE}/research/${SESSION_ID}`);
  expect(apiCalls("/api/v1/investigate").at(-1)?.body).toEqual({
    post_url: `https://x.com/NASA/status/${POST_ID}`,
    question: "Would this format work for a fitness coach?",
  });
  await disconnect();

  await tab.bringToFront();
  ({ popup, disconnect } = await openPopup(postUrl));
  await popup.getByRole("button", { name: "Report on @NASA" }).click();
  expect((await waitForPage((url) => url.startsWith(`${SITE}/creators/`))).url()).toBe(`${SITE}/creators/nasa`);
  expect(apiCalls("/api/v1/creators/reports").at(-1)?.body).toEqual({ handle: "NASA" });
  await disconnect();

  // Nothing but these requests ever reached the site, each with the key and without cookies.
  for (const call of recorded) {
    expect(["/api/v1/me", "/api/v1/saved", "/api/v1/investigate", "/api/v1/creators/reports"]).toContain(call.path);
    expect(call.cookie).toBeNull();
  }
});

test("on a profile, elsewhere, when the allowance is used up and when not connected", async () => {
  const profileUrl = "https://x.com/nasa/media";
  await openTab(profileUrl);
  let { popup, disconnect } = await openPopup(profileUrl);
  await expect(popup.locator("#profile-title")).toHaveText("@nasa");
  await expect(popup.locator("#view-post")).toBeHidden();
  await expect(popup.getByRole("button", { name: "Report on @nasa" })).toBeVisible();
  await shoot(popup, "popup-profile");
  await closePopup(popup, disconnect);

  // The daily allowance is used up: the site's message, a way to the app, and no new tab.
  const limitedUrl = "https://x.com/limited_user";
  await openTab(limitedUrl);
  ({ popup, disconnect } = await openPopup(limitedUrl));
  const pagesBefore = context.pages().length;
  await popup.getByRole("button", { name: "Report on @limited_user" }).click();
  await expect(popup.locator("#result")).toContainText("You've used today's 3 creator reports.");
  await expect(popup.getByRole("button", { name: "Open Legiit Intelligence" })).toBeVisible();
  await shoot(popup, "popup-allowance");
  await shoot(popup, "popup-allowance", "dark");
  expect(context.pages().length).toBe(pagesBefore);
  await closePopup(popup, disconnect);

  // Not a post or a profile.
  const homeUrl = "https://x.com/home";
  await openTab(homeUrl);
  ({ popup, disconnect } = await openPopup(homeUrl));
  await expect(popup.locator("#view-elsewhere")).toBeVisible();
  await expect(popup.locator("#elsewhere-text")).toContainText("Open a single post or a profile");
  await closePopup(popup, disconnect);

  const otherUrl = `${SITE}/today`;
  await openTab(otherUrl);
  ({ popup, disconnect } = await openPopup(otherUrl));
  await expect(popup.locator("#elsewhere-title")).toHaveText("Open a post or a profile on X");
  await shoot(popup, "popup-elsewhere");
  await closePopup(popup, disconnect);

  // A key saved for another site address is never sent here.
  await setStorage({ keyBaseUrl: "http://localhost:3000" });
  const postUrl = `https://x.com/nasa/status/${POST_ID}`;
  await openTab(postUrl);
  ({ popup, disconnect } = await openPopup(postUrl));
  await expect(popup.locator("#view-connect")).toBeVisible();
  await expect(popup.locator("#account")).toHaveText("Not connected");
  await shoot(popup, "popup-connect");
  await shoot(popup, "popup-connect", "dark");
  await closePopup(popup, disconnect);

  await removeStorage(["apiKey", "keyBaseUrl", "account"]);
  ({ popup, disconnect } = await openPopup(postUrl));
  await expect(popup.getByRole("heading", { name: "Connect your account" })).toBeVisible();
  await closePopup(popup, disconnect);
});
