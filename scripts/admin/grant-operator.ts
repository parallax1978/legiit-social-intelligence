/**
 * Grant or withdraw operator access for one account (finding 2 of the account security review).
 *
 *   npx tsx --conditions=react-server scripts/admin/grant-operator.ts grant  person@example.com
 *   npx tsx --conditions=react-server scripts/admin/grant-operator.ts revoke person@example.com
 *
 * Reads NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY from the environment or from
 * .env.local / .env (the way Next loads them). Run it from a trusted machine only: it uses the
 * service key.
 *
 * Operator access needs BOTH the role this script grants AND the address in ADMIN_EMAILS of the
 * deployment, checked on every request; nothing grants the role automatically. Every change is
 * written to the audit log. The script prints only "granted", "revoked" or "no such account".
 */
import { loadEnvConfig } from "@next/env";

loadEnvConfig(process.cwd());

const USAGE = "Usage: npx tsx --conditions=react-server scripts/admin/grant-operator.ts grant|revoke <email>";

async function main(): Promise<number> {
  const [change, email, ...rest] = process.argv.slice(2);
  if ((change !== "grant" && change !== "revoke") || !email || rest.length > 0 || !/^[^\s@]+@[^\s@]+$/.test(email)) {
    console.error(USAGE);
    return 2;
  }
  const { setOperatorRole } = await import("@/lib/auth/admin");
  const result = await setOperatorRole(email, change);
  console.log(result === "no_such_account" ? "no such account" : result);
  return 0;
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    // No details: the message could name the account.
    console.error(`Failed (${err instanceof Error ? err.name : "unknown error"}). Run it again: granting and revoking can safely be repeated.`);
    process.exit(1);
  },
);
