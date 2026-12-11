/**
 * The public site, in a real browser against the running app and the local database: the home
 * page, platforms, the topic directory and a topic page, the developer documentation (checked
 * against docs/INTERFACES.md), the legal pages, robots and sitemap, the removal form (an invalid
 * request and a real one) and shared links (research, a draft, and one switched off).
 *
 *   npx playwright test tests/e2e/public-site.spec.ts
 *
 * Everything this run creates is its own and is removed at the end: one account
 * (share-<random>@example.test, through the local admin API) whose share links go with it, and
 * one removal request for a made-up post id that is not in the library, with its audit entry and
 * the one request it took from the removal allowance of this network.
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { type Page, expect, test } from "@playwright/test";
import type { Database } from "../../src/lib/supabase/database.types";
import type { EvidenceItem } from "../../src/lib/research/types";
import { DraftSnapshotSchema, ResearchSnapshotSchema, type DraftSnapshot, type ResearchSnapshot } from "../../src/lib/share/types";

/* ------------------------------------------------------------------------------------------------
 * Local database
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

function suffix(): string {
  return randomBytes(4).toString("hex");
}

/* ------------------------------------------------------------------------------------------------
 * Page checks shared by every page
 * ---------------------------------------------------------------------------------------------- */

/** No sideways scrolling, on desktop and on a phone. */
async function expectNoSidewaysScroll(page: Page): Promise<void> {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow, "the page scrolls sideways").toBeLessThanOrEqual(0);
}

/** Words the public site must never show a visitor. */
const FORBIDDEN = /\b(Grok|xAI|outliers?|baselines?|prompts?|tokens?|queues?|ingest(ed|ion)?|corpus|real[- ]time|verified)\b/i;

async function expectCustomerWording(page: Page): Promise<void> {
  const text = (await page.locator("main").innerText()).replace(/\s+/g, " ");
  // The developer page documents developer keys, so "token" there means a bearer token by name.
  const checked = page.url().includes("/developers") ? text.replace(/\bbearer token\b/gi, "") : text;
  const match = FORBIDDEN.exec(checked);
  expect(match?.[0] ?? null, `customer-facing text contains "${match?.[0]}"`).toBeNull();
}

/**
 * Every robots directive on the page (Next.js may add its own tag beside the page's). Read through
 * `expect.poll`, so a development-server reload in the middle of the read is simply retried.
 */
async function robotsMeta(page: Page): Promise<string> {
  await page.waitForLoadState("load");
  return (await page.locator('meta[name="robots"]').evaluateAll((tags) => tags.map((t) => t.getAttribute("content") ?? ""))).join(", ");
}

/* ------------------------------------------------------------------------------------------------
 * Public pages
 * ---------------------------------------------------------------------------------------------- */

test.describe("public pages", () => {
  test("home: one promise, one primary action, and real examples or an honest explanation", async ({ page }) => {
    const res = await page.goto("/");
    expect(res?.status()).toBe(200);
    await expect(page).toHaveTitle(/Legiit Intelligence/);
    await expect(page.locator('link[rel="canonical"]')).toHaveAttribute("href", /^https?:\/\/[^/]+\/?$/);
    await expect.poll(() => robotsMeta(page)).not.toMatch(/noindex/);
    await expect(page.locator('meta[property="og:image"]').first()).toHaveAttribute("content", /opengraph-image/);

    const main = page.getByRole("main");
    await expect(main.getByRole("heading", { level: 1 })).toHaveText("See what is genuinely working on social media, and the posts that prove it.");
    await expect(main.getByRole("heading", { level: 1 })).toHaveCount(1);
    await expect(main.getByRole("link", { name: "Create free account" }).first()).toHaveAttribute("href", "/signup");

    // Examples come from the library; when it has none, the page explains what will appear instead.
    await expect(main.getByRole("heading", { name: "From the library" })).toBeVisible();
    const examples = main.locator('section[aria-labelledby="examples-title"]');
    const hasExamples = (await examples.getByRole("link", { name: /View on X/ }).count()) > 0;
    if (hasExamples) {
      await expect(examples.getByText("This creator's usual").first()).toBeVisible();
      for (const href of await examples.locator('a[href^="https://x.com/"]').evaluateAll((as) => as.map((a) => a.getAttribute("href") ?? ""))) {
        expect(href).toMatch(/^https:\/\/x\.com\/[^/]+\/status\/\d+$|^https:\/\/x\.com\/i\/status\/\d+$/);
      }
    } else {
      await expect(examples.getByRole("heading", { name: "Breakouts, with their numbers" })).toBeVisible();
    }

    await expect(main.getByRole("heading", { name: "How it works" })).toBeVisible();
    await expect(main.locator("#how-it-works ol > li")).toHaveCount(3);
    await expect(main.getByRole("heading", { name: "Why you can trust the evidence" })).toBeVisible();
    const platforms = main.locator('section[aria-labelledby="platforms-title"]');
    await expect(platforms.getByText("Live", { exact: true })).toHaveCount(1);
    await expect(platforms.getByText("In development", { exact: true })).toHaveCount(4);
    await expect(main.getByRole("heading", { name: "Find out what is working in your subject" })).toBeVisible();

    // No stock imagery, logo walls or testimonials: the only images are the post authors' initials.
    await expect(main.locator("img")).toHaveCount(0);
    await expect(main.getByText(/testimonial|trusted by|as seen in/i)).toHaveCount(0);

    await expectCustomerWording(page);
    await expectNoSidewaysScroll(page);
  });

  test("platforms: X is live and the others are in development", async ({ page }) => {
    expect((await page.goto("/platforms"))?.status()).toBe(200);
    const main = page.getByRole("main");
    await expect(main.getByRole("heading", { level: 1 })).toContainText("X today");
    await expect(main.getByText("Live", { exact: true })).toHaveCount(1);
    for (const name of ["Instagram", "TikTok", "YouTube", "Facebook"]) {
      await expect(main.getByText(name, { exact: true }).first()).toBeVisible();
    }
    await expect(main.getByText("In development", { exact: true }).first()).toBeVisible();
    await expectCustomerWording(page);
    await expectNoSidewaysScroll(page);
  });

  test("topics: the directory links to topic pages that show their findings with the evidence", async ({ page }) => {
    expect((await page.goto("/topics"))?.status()).toBe(200);
    const main = page.getByRole("main");
    await expect(main.getByRole("heading", { level: 1 })).toHaveText("What is working, subject by subject");
    await expectNoSidewaysScroll(page);

    const links = main.locator('a[href^="/topics/"]');
    if ((await links.count()) === 0) {
      await expect(main.getByRole("heading", { name: "No public topics yet" })).toBeVisible();
      return;
    }

    const href = (await links.first().getAttribute("href")) ?? "";
    expect(href).toMatch(/^\/topics\/[a-z0-9-]+$/);
    expect((await page.goto(href))?.status()).toBe(200);
    await expect(page.locator('link[rel="canonical"]')).toHaveAttribute("href", new RegExp(`${href}$`));
    await expect.poll(() => robotsMeta(page)).not.toMatch(/noindex/);
    const topic = page.getByRole("main");
    await expect(topic.getByRole("heading", { level: 1 })).toBeVisible();
    await expect(topic.getByText("Posts we measured on this subject", { exact: true })).toBeVisible();
    await expect(topic.getByText(/Searches return samples, not every post/)).toBeVisible();
    // Every reference chip points at a post shown on this page (or one revealed by "Show more").
    const anchors = await topic.locator('a[href^="#f-"]').evaluateAll((as) => as.map((a) => a.getAttribute("href") ?? ""));
    for (const anchor of anchors) await expect(page.locator(anchor)).toHaveCount(1);
    await expect(topic.getByRole("link", { name: "Create free account" }).last()).toHaveAttribute("href", "/signup");
    await expectCustomerWording(page);
    await expectNoSidewaysScroll(page);
  });

  test("an unknown topic and an unknown page say so and are not indexed", async ({ page }) => {
    await page.goto(`/topics/no-such-topic-${suffix()}`);
    await expect(page.getByRole("heading", { name: "We could not find that page" })).toBeVisible();
    await expect.poll(() => robotsMeta(page)).toMatch(/noindex/);

    const res = await page.goto(`/no-such-page-${suffix()}`);
    expect(res?.status()).toBe(404);
    await expect(page.getByRole("heading", { name: "We could not find that page" })).toBeVisible();
    await expect(page.getByRole("main").getByRole("link", { name: "Go to the home page" })).toHaveAttribute("href", "/");
    await expectNoSidewaysScroll(page);
  });

  test("developers: every endpoint and tool in the interface contract, with the key, MCP and extension steps", async ({ page }) => {
    const contract = readFileSync(resolve(__dirname, "../../docs/INTERFACES.md"), "utf8");
    const section = (n: number) => contract.slice(contract.indexOf(`## ${n}.`), contract.indexOf(`## ${n + 1}.`));
    const endpoints = [...section(2).matchAll(/`(GET|POST|DELETE|PUT|PATCH) (\/[^`\s?]+)/g)].map((m) => `${m[1]} ${m[2]}`);
    const tools = [...section(3).matchAll(/^\| `([a-z_]+)` \|/gm)].map((m) => m[1]);
    expect(endpoints.length).toBeGreaterThanOrEqual(20);
    expect(tools.length).toBeGreaterThanOrEqual(10);

    expect((await page.goto("/developers"))?.status()).toBe(200);
    const main = page.getByRole("main");
    await expect(main.getByRole("heading", { level: 1 })).toHaveText("Build with Legiit Intelligence");

    const keyLinks = main.getByRole("link", { name: "Settings → Developer keys" });
    await expect(keyLinks.first()).toBeVisible();
    for (const href of await keyLinks.evaluateAll((as) => as.map((a) => a.getAttribute("href")))) expect(href).toBe("/settings/developer-keys");

    const api = main.locator("#api");
    await expect(api.getByText(/\/api\/v1$/).first()).toBeVisible();
    await expect(api.getByRole("link", { name: "/api/v1/openapi.json" })).toHaveAttribute("href", "/api/v1/openapi.json");
    const documented = (await api.locator("article > div > code").allTextContents()).map((t) => t.replace(/^(GET|POST|DELETE|PUT|PATCH)/, "$1 ").replace(/\?.*$/, ""));
    for (const endpoint of endpoints) expect(documented, `${endpoint} is not documented`).toContain(endpoint);
    // Each endpoint has a runnable example that never carries a real key.
    await expect(api.locator("article")).toHaveCount(documented.length);
    const examples = await api.locator("article pre").allTextContents();
    expect(examples.length).toBe(documented.length);
    for (const example of examples) expect(example).toMatch(/^curl /);
    expect(examples.join("\n")).not.toMatch(/li_[A-Za-z0-9]{8}_[A-Za-z0-9]{32}/);

    const mcp = main.locator("#mcp");
    await expect(mcp.getByText(/\/api\/mcp$/).first()).toBeVisible();
    await expect(mcp.getByText(/Authorization: Bearer/).first()).toBeVisible();
    for (const tool of tools) await expect(mcp.getByText(tool, { exact: true }), `${tool} is not listed`).toHaveCount(1);

    const extension = main.locator("#extension");
    await expect(extension.getByRole("link", { name: /Download/ })).toHaveAttribute("href", "/downloads/legiit-intelligence-extension.zip");
    await expect(extension.getByText(/Load unpacked/).first()).toBeVisible();

    await expectCustomerWording(page);
    await expectNoSidewaysScroll(page);
  });

  test("privacy and terms are plain pages without the legal-review note", async ({ page }) => {
    for (const [path, title] of [
      ["/privacy", "Privacy policy"],
      ["/terms", "Terms of use"],
    ] as const) {
      expect((await page.goto(path))?.status()).toBe(200);
      const main = page.getByRole("main");
      await expect(main.getByRole("heading", { level: 1 })).toHaveText(title);
      await expect(main.getByText(/Last updated/).first()).toBeVisible();
      await expect(main.getByText(/LEGAL REVIEW/i)).toHaveCount(0);
      // The on-page contents link to sections that exist.
      const anchors = await main.locator('nav a[href^="#"]').evaluateAll((as) => as.map((a) => a.getAttribute("href") ?? ""));
      expect(anchors.length).toBeGreaterThan(3);
      for (const anchor of anchors) await expect(page.locator(anchor)).toHaveCount(1);
      await expectCustomerWording(page);
      await expectNoSidewaysScroll(page);
    }
  });

  test("robots.txt and the sitemap", async ({ request }) => {
    const robots = await request.get("/robots.txt");
    expect(robots.status()).toBe(200);
    const robotsText = await robots.text();
    expect(robotsText).toMatch(/^Allow: \/$/m);
    for (const path of ["/api/", "/settings", "/today", "/research", "/admin"]) expect(robotsText).toContain(`Disallow: ${path}`);
    const sitemapUrl = /^Sitemap: (\S+)$/m.exec(robotsText)?.[1] ?? "";
    expect(sitemapUrl).toMatch(/\/sitemap\.xml$/);

    const sitemap = await request.get("/sitemap.xml");
    expect(sitemap.status()).toBe(200);
    const locs = [...(await sitemap.text()).matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => new URL(m[1]).pathname);
    for (const path of ["/", "/topics", "/platforms", "/developers", "/privacy", "/terms", "/removal"]) expect(locs).toContain(path);
    for (const path of locs) expect(path).toMatch(/^\/$|^\/(topics|platforms|developers|privacy|terms|removal)$|^\/topics\/[^/]+$|^\/creators\/[^/]+$/);
  });

  test("the share image renders", async ({ request }) => {
    const image = await request.get("/opengraph-image");
    expect(image.status()).toBe(200);
    expect(image.headers()["content-type"]).toContain("image/png");
    expect((await image.body()).byteLength).toBeGreaterThan(5_000);
  });
});

/* ------------------------------------------------------------------------------------------------
 * Removal requests
 * ---------------------------------------------------------------------------------------------- */

/** A post id for a moment in the past (X ids carry their creation time), so the form accepts it. */
function pastPostId(): string {
  const X_EPOCH = 1288834974657n;
  const created = BigInt(Date.now()) - 86_400_000n * 30n - BigInt(randomBytes(3).readUIntBE(0, 3));
  return (((created - X_EPOCH) << 22n) | BigInt(randomBytes(2).readUInt16BE(0))).toString();
}

type Window = { bucket: string; window_start: string; count: number };

async function removalWindows(): Promise<Window[]> {
  const { data, error } = await db().from("rate_limits").select("bucket, window_start, count").like("bucket", "removal:ip:%");
  if (error) throw new Error(`Could not read the removal allowance: ${error.message}`);
  return data ?? [];
}

/** Give back what this test took from the removal allowance of this network, and nothing more. */
async function refundRemovalAllowance(before: readonly Window[], taken: number): Promise<void> {
  let left = taken;
  for (const now of await removalWindows()) {
    if (left <= 0) break;
    const was = before.find((w) => w.bucket === now.bucket && w.window_start === now.window_start)?.count ?? 0;
    const give = Math.min(now.count - was, left);
    if (give <= 0) continue;
    const next = now.count - give;
    const query = next > 0 ? db().from("rate_limits").update({ count: next }) : db().from("rate_limits").delete();
    const { error } = await query.eq("bucket", now.bucket).eq("window_start", now.window_start);
    if (error) throw new Error(`Could not refund the removal allowance: ${error.message}`);
    left -= give;
  }
}

test.describe("removal requests", () => {
  const requestIds: string[] = [];
  let windowsBefore: Window[] = [];
  let taken = 0;

  test.beforeAll(async () => {
    windowsBefore = await removalWindows();
  });

  test.afterAll(async () => {
    if (requestIds.length > 0) {
      await db().from("audit_log").delete().eq("action", "removal.submit").in("target", requestIds);
      await db().from("removal_requests").delete().in("id", requestIds);
    }
    await refundRemovalAllowance(windowsBefore, taken);
  });

  test("an invalid link is explained next to the field, and nothing is stored", async ({ page }) => {
    expect((await page.goto("/removal"))?.status()).toBe(200);
    const main = page.getByRole("main");
    await expect(main.getByRole("heading", { level: 1 })).toHaveText("Ask us to remove a post or an account");
    await main.getByRole("radio", { name: /A post/ }).check();
    await main.getByLabel("Link to the post on X").fill("not a link at all");
    await main.getByRole("button", { name: "Send request" }).click();
    const field = main.getByLabel("Link to the post on X");
    await expect(field).toHaveAttribute("aria-invalid", "true");
    await expect(main.getByText(/Enter the link to the post on X/)).toBeVisible();
    await expect(main.getByText("Request received")).toHaveCount(0);
    await expectNoSidewaysScroll(page);
  });

  test("a request for a post is received, stored once, and explained", async ({ page }) => {
    const postId = pastPostId();
    await page.goto("/removal");
    const main = page.getByRole("main");
    await main.getByRole("radio", { name: /A post/ }).check();
    await main.getByLabel("Link to the post on X").fill(`https://x.com/someone_${suffix()}/status/${postId}`);
    await main.getByLabel(/Your email address/).fill(`removal-${suffix()}@example.test`);
    await main.getByLabel(/Anything we should know/).fill("I wrote this post and would like it left out. (automated test)");
    await main.getByRole("button", { name: "Send request" }).click();
    await expect(main.getByText("Request received")).toBeVisible();
    taken += 1;

    const { data, error } = await db().from("removal_requests").select("id, kind, reference, status, requester_email, reason").like("reference", `%/status/${postId}`);
    expect(error).toBeNull();
    expect(data ?? []).toHaveLength(1);
    const row = (data ?? [])[0];
    requestIds.push(row.id);
    expect(row).toMatchObject({ kind: "post", status: "open", reference: `https://x.com/i/status/${postId}` });
    expect(row.requester_email).toMatch(/@example\.test$/);
    // The request id is never shown to the visitor.
    await expect(main.getByText(row.id)).toHaveCount(0);

    await main.getByRole("button", { name: "Send another request" }).click();
    await expect(main.getByLabel("Link to the post on X")).toHaveValue("");
    await expect(main.getByText("What happens next")).toBeVisible();
    await expectNoSidewaysScroll(page);
  });
});

/* ------------------------------------------------------------------------------------------------
 * Shared links
 * ---------------------------------------------------------------------------------------------- */

test.describe("shared links", () => {
  let userId = "";
  let evidence: EvidenceItem[] = [];
  const tokens = { research: "", draft: "", revoked: "" };

  test.beforeAll(async () => {
    const email = `share-${suffix()}@example.test`;
    const { data, error } = await db().auth.admin.createUser({
      email,
      password: `Kx7-${randomBytes(6).toString("hex")}-Qz!`,
      email_confirm: true,
      app_metadata: { li_origin: "intel" },
    });
    if (error || !data.user) throw new Error(`Could not create a test account: ${error?.message ?? "no user"}`);
    userId = data.user.id;

    // Real posts from the library, as a finding froze them: a share only shows posts still in it.
    const { data: findings, error: findingsError } = await db().from("findings").select("body").eq("status", "active").order("score", { ascending: false }).limit(100);
    if (findingsError) throw new Error(`Could not read findings: ${findingsError.message}`);
    for (const f of findings ?? []) {
      const items = (f.body as { evidence?: EvidenceItem[] } | null)?.evidence ?? [];
      const ids = items.map((e) => e.post_id);
      if (ids.length < 2) continue;
      const { data: posts } = await db().from("posts").select("id, status").in("id", ids.slice(0, 2));
      if ((posts ?? []).filter((p) => p.status !== "removed" && p.status !== "quarantined").length === 2) {
        evidence = items.slice(0, 2).map((e, i) => ({ ...e, alias: `P${i + 1}` }));
        break;
      }
    }
  });

  test.afterAll(async () => {
    // Share links go with the account (ON DELETE CASCADE).
    if (userId) await db().auth.admin.deleteUser(userId);
  });

  async function share(kind: "research" | "draft", snapshot: ResearchSnapshot | DraftSnapshot, revoked = false): Promise<string> {
    const token = randomBytes(24).toString("base64url");
    const { error } = await db()
      .from("shares")
      .insert({ token, user_id: userId, kind, title: snapshot.title, snapshot, revoked_at: revoked ? new Date().toISOString() : null });
    if (error) throw new Error(`Could not store a share link: ${error.message}`);
    return token;
  }

  test("shared research shows the report with its evidence, is never indexed, and invites a sign-up", async ({ page }) => {
    test.skip(evidence.length < 2, "The local library has no finding with two live posts to share.");
    const [p1, p2] = evidence;
    // P3 is a post that has left the library since sharing: it is withdrawn, with its references.
    const gone: EvidenceItem = { ...p1, alias: "P3", post_id: `gone-${suffix()}`, text: `A withdrawn post ${suffix()}` };
    const title = `What is working in cold email ${suffix()}`;
    const now = new Date().toISOString();
    const snapshot = ResearchSnapshotSchema.parse({
      version: 1,
      kind: "research",
      title,
      shared_at: now,
      report: {
        headline: title,
        answer: "Posts that lead with one concrete result do best [P1, P2]. One more example was found [P3].",
        confidence: "moderate",
        key_findings: [{ title: "Lead with the result", detail: "The two strongest posts open with the outcome [P1].", evidence: ["P1", "P3"] }],
        patterns: [
          {
            name: "The takeaway comes first",
            kind: "hook",
            observed: "Both posts state the lesson in the first line [P1, P2].",
            interpretation: "A reader can tell at once whether the post is for them.",
            evidence: ["P1", "P2"],
            independent_creators: 2,
            strength: "single_example",
          },
        ],
        trends: [],
        audience: [],
        debates: [],
        opportunities: [],
        creators: [],
        limitations: ["Two creators is too few to call this a repeated pattern."],
        evidence: [p1, p2, gone],
        window: { from: "2026-11-01T00:00:00.000Z", to: "2026-12-01T00:00:00.000Z" },
        generated_at: now,
      },
    });
    tokens.research = await share("research", snapshot);

    expect((await page.goto(`/r/${tokens.research}`))?.status()).toBe(200);
    await expect.poll(() => robotsMeta(page)).toMatch(/noindex/);
    await expect(page.locator('meta[name="referrer"]')).toHaveAttribute("content", "no-referrer");
    await expect(page).toHaveTitle(new RegExp(title));
    const main = page.getByRole("main");
    await expect(main.getByText("Shared research")).toBeVisible();
    await expect(main.getByRole("heading", { level: 1 })).toHaveText(title);
    await expect(main.getByRole("heading", { name: "The answer" })).toBeVisible();
    await expect(main.getByText("Posts that lead with one concrete result do best")).toBeVisible();
    await expect(main.getByRole("heading", { name: "Lead with the result" })).toBeVisible();
    await expect(main.getByRole("heading", { name: "The takeaway comes first" })).toBeVisible();
    await expect(main.getByText("Moderate evidence")).toBeVisible();
    await expect(main.getByText("1 post no longer shown")).toBeVisible();
    await expect(main.getByText(gone.text)).toHaveCount(0);
    await expect(main.getByText("P3", { exact: true })).toHaveCount(0);
    await expect(main.getByRole("heading", { name: "The posts behind this" })).toBeVisible();
    await expect(main.locator(`a[href="${p1.url}"]`).first()).toBeVisible();
    await expect(main.getByRole("link", { name: "Create your free account" }).first()).toHaveAttribute("href", "/signup");
    await expectCustomerWording(page);
    await expectNoSidewaysScroll(page);

    // The visit was counted, and only by the page itself (not by its metadata).
    await expect
      .poll(async () => (await db().from("shares").select("view_count").eq("token", tokens.research).single()).data?.view_count ?? 0)
      .toBeGreaterThanOrEqual(1);
  });

  test("a shared draft shows the content and the posts it learned from", async ({ page }) => {
    test.skip(evidence.length < 2, "The local library has no finding with two live posts to share.");
    const title = `Hooks for a launch post ${suffix()}`;
    const snapshot = DraftSnapshotSchema.parse({
      version: 1,
      kind: "draft",
      title,
      shared_at: new Date().toISOString(),
      draft: {
        kind: "hooks",
        platform: "x",
        items: [
          { label: "Hook 1", body: "We cut our onboarding to one screen. Here is what happened next.", notes: null, evidence: ["P1"] },
          { label: "Hook 2", body: "The cheapest change we made last year did the most.", notes: "Use your own numbers.", evidence: ["P2"] },
        ],
        rationale: "Both open with a concrete result, like the strongest posts [P1].",
        evidence,
      },
    });
    tokens.draft = await share("draft", snapshot);

    expect((await page.goto(`/r/${tokens.draft}`))?.status()).toBe(200);
    await expect.poll(() => robotsMeta(page)).toMatch(/noindex/);
    const main = page.getByRole("main");
    await expect(main.getByText("Shared draft")).toBeVisible();
    await expect(main.getByRole("heading", { level: 1 })).toHaveText(title);
    await expect(main.getByRole("heading", { name: "The drafts (2)" })).toBeVisible();
    await expect(main.getByText("We cut our onboarding to one screen.")).toBeVisible();
    await expect(main.getByText("Use your own numbers.")).toBeVisible();
    await expect(main.getByRole("heading", { name: "Why these" })).toBeVisible();
    await expect(main.getByRole("heading", { name: "The posts behind this" })).toBeVisible();
    await expect(main.getByRole("link", { name: "Create your free account" }).first()).toBeVisible();
    await expectNoSidewaysScroll(page);
  });

  test("a switched-off link and a malformed one are not available, and invite a sign-up", async ({ page }) => {
    test.skip(evidence.length < 2, "The local library has no finding with two live posts to share.");
    const snapshot = DraftSnapshotSchema.parse({
      version: 1,
      kind: "draft",
      title: `Switched off ${suffix()}`,
      shared_at: new Date().toISOString(),
      draft: { kind: "post", platform: null, items: [{ label: "Post", body: "Not visible.", notes: null, evidence: [] }], rationale: "", evidence: [] },
    });
    tokens.revoked = await share("draft", snapshot, true);

    for (const path of [`/r/${tokens.revoked}`, "/r/not-a-token", `/r/${randomBytes(24).toString("base64url")}`]) {
      await page.goto(path);
      await expect.poll(() => robotsMeta(page)).toMatch(/noindex/);
      const main = page.getByRole("main");
      await expect(main.getByRole("heading", { name: "This shared link is not available" })).toBeVisible();
      await expect(main.getByText("Not visible.")).toHaveCount(0);
      await expect(main.getByRole("link", { name: "Create your free account" })).toHaveAttribute("href", "/signup");
    }
    const { data } = await db().from("shares").select("view_count").eq("token", tokens.revoked).single();
    expect(data?.view_count).toBe(0);
  });
});
