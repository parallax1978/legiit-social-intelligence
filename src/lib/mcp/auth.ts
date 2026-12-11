import "server-only";
import type { Actor } from "@/lib/auth/actor";
import { API_KEY_SCOPES, actorFromApiKey, apiRateLimit, hashApiKey, isApiKeyFormat, type ApiKeyScope } from "@/lib/auth/api-keys";
import { ApiError, isApiError } from "@/lib/auth/errors";
import { buckets, peekLimit, takeLimit } from "@/lib/limits";
import { getPolicy } from "@/lib/settings/store";
import { svc } from "@/lib/supabase/service";

/**
 * Authentication of MCP requests: the customer's API key as a Bearer token, through the same
 * `actorFromApiKey` the REST API uses (format, lookup, revoked/expired, the per-account requests
 * per minute, the account itself, and the per-address limit on keys that do not work).
 *
 * MCP requests are not tied to one permission: `tools/list` needs none of them and each tool checks
 * its own (see tools.ts). `actorFromApiKey` requires one scope, so the key's own scopes are looked
 * up first and one the key has is asked for; the tool then checks `actor.scopes`.
 */

export type RateState = { limit: number; remaining: number; resetAt: Date };

export type McpAuth = { ok: true; actor: Actor; rate: RateState | null } | { ok: false; error: ApiError; rate: RateState | null; keyPresented: boolean };

const UNAVAILABLE = "We could not check your API key just now. Please try again in a moment.";

/** The key sent with the request, by the same rules as actorFromApiKey: `Authorization: Bearer <key>` or `x-api-key`. */
function presentedKey(headers: Headers): string | null {
  const authorization = headers.get("authorization");
  if (authorization) {
    const match = /^Bearer\s+(\S+)\s*$/i.exec(authorization);
    if (match?.[1]) return match[1];
  }
  const header = headers.get("x-api-key");
  return header ? header.trim() : null;
}

/** The scopes of a key, read by its hash; null when there is no such key (actorFromApiKey then refuses it). */
async function keyScopes(key: string): Promise<{ userId: string; scopes: string[] } | null> {
  const found = await svc().from("api_keys").select("user_id, scopes").eq("key_hash", hashApiKey(key)).maybeSingle();
  if (found.error) throw new ApiError(503, "unavailable", UNAVAILABLE);
  return found.data ? { userId: found.data.user_id, scopes: found.data.scopes } : null;
}

/** The per-minute state of an account whose limit was reached, for the X-RateLimit-* headers of a 429. */
async function exhaustedAccountState(userId: string): Promise<RateState | null> {
  try {
    const policy = await getPolicy();
    const state = await peekLimit(buckets.apiAccount(userId), { limit: policy.usage.apiRequestsPerMinute, windowSeconds: 60 });
    return state.allowed ? null : { limit: state.limit, remaining: 0, resetAt: state.resetAt };
  } catch {
    return null;
  }
}

/** Authenticate one MCP request. Takes one of the account's requests for this minute. */
export async function authenticateMcp(request: Request): Promise<McpAuth> {
  const raw = request.headers.get("authorization") ?? request.headers.get("x-api-key");
  const keyPresented = raw !== null && raw.trim() !== "";
  const key = presentedKey(request.headers);
  let owner: { userId: string; scopes: string[] } | null = null;
  try {
    if (key && isApiKeyFormat(key)) owner = await keyScopes(key);
    const scope: ApiKeyScope = API_KEY_SCOPES.find((s) => owner?.scopes.includes(s)) ?? "read";
    const actor = await actorFromApiKey(request, scope);
    const state = apiRateLimit(actor);
    return { ok: true, actor, rate: state ? { limit: state.limit, remaining: state.remaining, resetAt: state.resetAt } : null };
  } catch (err) {
    if (!isApiError(err)) return { ok: false, error: new ApiError(503, "unavailable", UNAVAILABLE), rate: null, keyPresented };
    const rate = err.status === 429 && owner ? await exhaustedAccountState(owner.userId) : null;
    return { ok: false, error: err, rate, keyPresented };
  }
}

/**
 * Count the extra JSON-RPC messages of a batch against the account's requests per minute (the HTTP
 * request itself was counted when the key was checked). A refused charge uses nothing.
 */
export async function chargeExtraMessages(actor: Actor, extra: number): Promise<{ ok: true; rate: RateState | null } | { ok: false; error: ApiError; rate: RateState | null }> {
  if (extra <= 0) return { ok: true, rate: null };
  try {
    const policy = await getPolicy();
    const result = await takeLimit(buckets.apiAccount(actor.userId), { limit: policy.usage.apiRequestsPerMinute, windowSeconds: 60, cost: extra });
    const rate = { limit: result.limit, remaining: result.remaining, resetAt: result.resetAt };
    if (result.allowed) return { ok: true, rate };
    const error = ApiError.rateLimited(
      result.retryAfterSeconds,
      `Each message in a batch counts as a request, and your account can make ${result.limit} API requests a minute. Please try again in ${result.retryAfterSeconds} seconds.`,
    );
    return { ok: false, error, rate };
  } catch {
    return { ok: false, error: new ApiError(503, "unavailable", "We could not count this request just now. Please try again in a moment."), rate: null };
  }
}
