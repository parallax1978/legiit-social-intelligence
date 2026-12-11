/**
 * LOCAL DEVELOPMENT ONLY: fills the local database with demo research so pages have something to show.
 *
 *   npx tsx --conditions=react-server scripts/dev/seed.ts [topic name ...]
 *
 * It refuses to run unless the demo provider is on (INTEL_FAKE_PROVIDER=1) and the database is local.
 * Every post, creator and number it produces comes from the demo provider and must never reach production.
 * Topics are researched through the real engine (sweep → collection → lenses), run in-process.
 */
import { loadEnvConfig } from "@next/env";

loadEnvConfig(process.cwd());

const DEFAULT_TOPICS = ["SEO", "AI tools for marketers", "Strength training", "Indie game development"];

async function main(): Promise<void> {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
  if (process.env.INTEL_FAKE_PROVIDER !== "1" || !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/.test(url)) {
    console.error("Refusing to seed: this script only runs against the local database with the demo provider (INTEL_FAKE_PROVIDER=1).");
    process.exit(1);
  }
  const { resolveTopic } = await import("@/lib/corpus/topics");
  const { requestSweep } = await import("@/lib/agents/requests");
  const { svc, unwrap } = await import("@/lib/supabase/service");
  const { drainJobs } = await import("../../tests/support/drain");

  const names = process.argv.slice(2).length > 0 ? process.argv.slice(2) : DEFAULT_TOPICS;
  for (const name of names) {
    const topic = await resolveTopic({ name, origin: "admin" }, { activate: true });
    unwrap(await svc().from("topics").update({ status: "active", is_public: true }).eq("id", topic.id), "make topic public");
    const sweep = await requestSweep(topic.id, "manual");
    console.log(`${name}: sweep ${sweep.queued ? "queued" : `not queued (${sweep.reason})`}`);
    const result = await drainJobs({ topicIds: [topic.id], maxJobs: 400, concurrency: 2 });
    console.log(`${name}: ran ${result.ran} steps, ${result.failed} failed${result.errors.length ? `: ${result.errors[0]?.error}` : ""}`);
    const { count } = await svc().from("findings").select("id", { count: "exact", head: true }).eq("topic_id", topic.id);
    console.log(`${name}: ${count ?? 0} findings`);
  }
  console.log("Seed finished.");
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
