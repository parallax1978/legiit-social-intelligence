import "server-only";
import { apiRateLimit } from "@/lib/auth/api-keys";
import { getProfile } from "@/lib/auth/profile";
import { listAllowances } from "@/lib/limits";
import { endpoint } from "../http";
import { toApiAllowance } from "../mappers";
import { API_SCOPES, type ApiAccount } from "../schemas";
import { OPS } from "../spec";

/** GET /me — the account, this key's permissions, today's allowances and the per-minute request budget. */
export const getMe = endpoint(OPS.getMe, async ({ actor }) => {
  const [profile, allowances] = await Promise.all([getProfile(actor), listAllowances(actor)]);
  const rate = apiRateLimit(actor);
  const name = profile?.display_name?.trim() ?? "";
  const body: ApiAccount = {
    email: actor.email,
    name: name === "" ? null : name,
    email_confirmed: actor.emailVerified,
    scopes: API_SCOPES.filter((scope) => actor.scopes.includes(scope)),
    allowances: allowances.map(toApiAllowance),
    rate_limit: rate ? { limit: rate.limit, remaining: Math.max(0, rate.remaining), reset_at: rate.resetAt.toISOString() } : null,
  };
  return { status: 200, body };
});
