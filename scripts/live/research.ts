/**
 * Live end-to-end research check (a development tool, never part of the deployed application).
 *
 * Runs complete customer research, exactly as the product does it (startResearch → planning,
 * searches, evaluation, creator history checks, second checks, follower lookups, report), against
 * the REAL provider, on the LOCAL database, and writes a plain summary: time, cost by step, how the
 * evidence was classified, and the report's headline, answer and limitations.
 *
 * Usage:
 *   NODE_USE_ENV_PROXY=1 XAI_API_KEY=xai-proxy-injected npx tsx --conditions=react-server \
 *     scripts/live/research.ts --question "..." [--depth quick|standard|deep] [--out docs/validation/end-to-end]
 *
 * Add INTEL_FAKE_PROVIDER=1 (and drop the key) for a free rehearsal with the demo provider.
 * Refuses to run against anything but the local database.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadEnvConfig } from "@next/env";
import { ensureProfileForAccount } from "@/lib/auth/profile";
import { env } from "@/lib/env";
import { actorForUser } from "@/lib/research/allowance";
import { getRunView, startResearch } from "@/lib/research/sessions";
import { svc } from "@/lib/supabase/service";
import { drainJobs } from "../../tests/support/drain";

loadEnvConfig(process.cwd());

function arg(name: string): string | null {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
}

const question = arg("question");
const depth = (arg("depth") ?? "standard") as "quick" | "standard" | "deep";
const outDir = arg("out");
if (!question) throw new Error('Give a question: --question "..."');
const url = env.supabaseUrl();
if (!/^http:\/\/(127\.0\.0\.1|localhost):/.test(url)) throw new Error("Refusing: this check only runs against the local database.");
if (!env.fakeProvider() && !env.xaiApiKey()) throw new Error("No provider: set XAI_API_KEY (live) or INTEL_FAKE_PROVIDER=1 (rehearsal).");

const EMAIL = "live-check@example.test";

async function testUser(): Promise<string> {
  const db = svc();
  const found = await db.rpc("account_by_email", { p_email: EMAIL });
  const existing = Array.isArray(found.data) && found.data.length > 0 ? (found.data[0] as { user_id: string }).user_id : null;
  if (existing) return existing;
  const created = await db.auth.admin.createUser({ email: EMAIL, password: `Live-${Math.random().toString(36).slice(2)}-Check9!`, email_confirm: true });
  if (created.error || !created.data.user) throw new Error(`could not create the local test account: ${created.error?.message}`);
  await ensureProfileForAccount(created.data.user.id);
  return created.data.user.id;
}

const money = (n: number) => `$${n.toFixed(3)}`;

async function main() {
  const userId = await testUser();
  // The local test account is not held to the daily allowance (this is a measurement, not a customer).
  await svc().from("rate_limits").delete().like("bucket", `usage:%:user:${userId}`);
  const actor = await actorForUser(userId);
  if (!actor) throw new Error("test account unavailable");

  const started = Date.now();
  const { runId, sessionId } = await startResearch(actor, { question: question as string, depth, origin: "app", notify: false });
  console.log(`run ${runId} started (${depth})`);
  const drained = await drainJobs({ userIds: [userId], runIds: [runId], maxJobs: 600, concurrency: 4, budgetMs: 280_000 });
  const seconds = Math.round((Date.now() - started) / 1000);

  const view = await getRunView(actor, runId);
  const calls = (await svc().from("provider_calls").select("operation, cost_usd, duration_ms, status").eq("run_id", runId)).data ?? [];
  const byOp = new Map<string, { n: number; cost: number; ms: number; failed: number }>();
  for (const c of calls) {
    const k = byOp.get(c.operation) ?? { n: 0, cost: 0, ms: 0, failed: 0 };
    k.n++;
    k.cost += Number(c.cost_usd ?? 0);
    k.ms += Number(c.duration_ms ?? 0);
    if (c.status !== "ok" && c.status !== "success") k.failed++;
    byOp.set(c.operation, k);
  }
  const total = [...byOp.values()].reduce((s, v) => s + v.cost, 0);
  const posts = (await svc().from("run_posts").select("classification, role, source, posts(views, creator_id)").eq("run_id", runId)).data ?? [];
  const byClass = new Map<string, number>();
  for (const p of posts) if (p.role === "example") byClass.set(p.classification ?? "unclassified", (byClass.get(p.classification ?? "unclassified") ?? 0) + 1);
  const examples = posts.filter((p) => p.role === "example");
  const creators = new Set(examples.map((p) => (p.posts as { creator_id?: string } | null)?.creator_id).filter(Boolean));

  const lines: string[] = [];
  lines.push(`# ${question}`, "");
  lines.push(`- Depth: ${depth}. Status: **${view?.status}** (${view?.phase}). Time: **${Math.floor(seconds / 60)} min ${seconds % 60} s** (4 jobs side by side, as the worker runs them).`);
  lines.push(`- Cost: **${money(total)}** over ${calls.length} provider requests. Jobs: ${drained.done} done, ${drained.retried} retried, ${drained.failed} failed.`);
  lines.push(`- Posts considered: ${posts.length}; examples: ${examples.length} from ${creators.size} creators; discussion: ${posts.filter((p) => p.role === "discussion").length}; set aside: ${posts.filter((p) => p.role === "rejected").length}.`);
  lines.push(`- Examples by class: ${[...byClass.entries()].map(([k, v]) => `${k} ${v}`).join(", ") || "none"}.`);
  lines.push("", "| Step | Requests | Cost | Time (sum) |", "|---|---:|---:|---:|");
  for (const [op, v] of [...byOp.entries()].sort((a, b) => b[1].cost - a[1].cost)) lines.push(`| ${op} | ${v.n}${v.failed ? ` (${v.failed} failed)` : ""} | ${money(v.cost)} | ${Math.round(v.ms / 1000)} s |`);
  if (view?.report) {
    const r = view.report;
    lines.push("", `## ${r.headline}`, "", `Confidence: ${r.confidence}.`, "", r.answer, "");
    lines.push("### Key findings", ...r.key_findings.map((f) => `- **${f.title}** — ${f.detail}`), "");
    if (view.quality?.limitations.length) lines.push("### Limitations", ...view.quality.limitations.map((l) => `- ${l}`), "");
  }
  if (view?.error) lines.push("", `Error shown to the customer: ${view.error.message}`);
  if (drained.errors.length) lines.push("", "Job errors:", ...drained.errors.slice(0, 10).map((e) => `- ${e.kind}: ${e.error.slice(0, 200)}`));
  lines.push("", `Conversation ${sessionId}, run ${runId} (local database).`);
  const text = lines.join("\n");
  console.log(text);
  if (outDir) {
    mkdirSync(outDir, { recursive: true });
    const name = `${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}-${question!.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40)}.md`;
    writeFileSync(join(outDir, name), text + "\n");
    console.log(`written to ${join(outDir, name)}`);
  }
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
