import { loadEnvConfig } from "@next/env";
import { createClient } from "@supabase/supabase-js";

/**
 * Before a local browser run: forget the per-address counters and the app-wide sign-in caps. Locally no client address is
 * trusted, so every test shares one address bucket and earlier runs would trip the sign-in and
 * sign-up limits. Only ever touches a local database; against a deployment it does nothing.
 */
export default async function globalSetup(): Promise<void> {
  loadEnvConfig(process.cwd());
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";
  const base = process.env.E2E_BASE_URL ?? "http://127.0.0.1:3000";
  const local = (address: string) => /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(address);
  if (!url || !key || !local(url) || !local(base)) return;
  const db = createClient(url, key, { db: { schema: "intel" }, auth: { persistSession: false, autoRefreshToken: false } });
  for (const pattern of ["%:ip:%", "%:all%"]) {
    const { error } = await db.from("rate_limits").delete().like("bucket", pattern);
    if (error) console.warn(`[e2e] could not reset the shared counters (${pattern}): ${error.message}`);
  }
}
