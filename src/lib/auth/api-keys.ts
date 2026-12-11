import "server-only";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { audit } from "@/lib/events";
import { AUTH_LIMITS, buckets, clientIp, takeLimit, type LimitResult } from "@/lib/limits/rate";
import { getPolicy } from "@/lib/settings/store";
import { svc, unwrapOne, unwrapRows } from "@/lib/supabase/service";
import type { Actor } from "./actor";
import { lookupAccount, type AccountInfo } from "./admin";
import { ApiError } from "./errors";

/**
 * API keys for the REST API, the MCP server and the browser extension.
 *
 * A key looks like `li_<8 public characters>_<32 secret characters>`. Only its SHA-256 hash is
 * stored; the key itself is returned once, when it is created, and can never be shown again.
 */

export const API_KEY_SCOPES = ["read", "research", "write"] as const;
export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

/** Keys that are neither revoked nor expired, per customer. */
export const MAX_LIVE_API_KEYS = 10;

/** No look-alike characters (0/O, 1/l/I, o). */
const KEY_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz";
const PUBLIC_LENGTH = 8;
const SECRET_LENGTH = 32;
const KEY_FORMAT = new RegExp(`^li_[${KEY_ALPHABET}]{${PUBLIC_LENGTH}}_[${KEY_ALPHABET}]{${SECRET_LENGTH}}$`);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SUMMARY_COLUMNS = "id, name, prefix, scopes, created_via, last_used_at, expires_at, revoked_at, created_at";

/** What a customer may see about one of their keys. Never the key or its hash. */
export type ApiKeySummary = {
  id: string;
  name: string;
  /** The visible start of the key ("li_AB12cd34"), to tell keys apart. */
  prefix: string;
  scopes: ApiKeyScope[];
  createdVia: "app" | "extension";
  lastUsedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
  createdAt: string;
};

type SummaryRow = {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  created_via: string;
  last_used_at: string | null;
  expires_at: string | null;
  revoked_at: string | null;
  created_at: string;
};

function isScope(value: string): value is ApiKeyScope {
  return (API_KEY_SCOPES as readonly string[]).includes(value);
}

function toSummary(row: SummaryRow): ApiKeySummary {
  return {
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    scopes: row.scopes.filter(isScope),
    createdVia: row.created_via === "extension" ? "extension" : "app",
    lastUsedAt: row.last_used_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    createdAt: row.created_at,
  };
}

/** Characters drawn uniformly from the key alphabet with the system's secure random source. */
function randomCharacters(length: number): string {
  const usable = 256 - (256 % KEY_ALPHABET.length);
  let out = "";
  while (out.length < length) {
    for (const byte of randomBytes(length * 2)) {
      if (byte >= usable) continue;
      out += KEY_ALPHABET[byte % KEY_ALPHABET.length];
      if (out.length === length) break;
    }
  }
  return out;
}

/** SHA-256 of a key, in hex: the only form in which a key is stored. */
export function hashApiKey(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex");
}

/** Does this text have the shape of one of our keys? Says nothing about whether it exists. */
export function isApiKeyFormat(value: unknown): value is string {
  return typeof value === "string" && KEY_FORMAT.test(value);
}

/** A new random key with its stored parts. Nothing is saved. */
export function generateApiKey(): { key: string; prefix: string; hash: string } {
  const prefix = `li_${randomCharacters(PUBLIC_LENGTH)}`;
  const key = `${prefix}_${randomCharacters(SECRET_LENGTH)}`;
  return { key, prefix, hash: hashApiKey(key) };
}

function sameHash(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

const createSchema = z.object({
  name: z.string().trim().min(1, "Give the key a name so you can recognise it later.").max(60, "Use 60 characters or fewer."),
  scopes: z
    .array(z.enum(API_KEY_SCOPES), { error: "Choose what the key may do." })
    .min(1, "Choose at least one thing the key may do.")
    .transform((scopes) => API_KEY_SCOPES.filter((scope) => scopes.includes(scope))),
  createdVia: z.enum(["app", "extension"]).default("app"),
  expiresAt: z
    .date()
    .refine((date) => date.getTime() > Date.now(), "Choose a date in the future.")
    .nullable()
    .default(null),
});

export type CreateApiKeyInput = z.input<typeof createSchema>;

export type CreateApiKeyResult =
  | { ok: true; /** The full key. Shown once: it cannot be recovered later. */ key: string; apiKey: ApiKeySummary }
  | { ok: false; code: "invalid" | "forbidden" | "email_unverified" | "limit_reached" | "rate_limited" | "unavailable"; message: string; fieldErrors?: Record<string, string> };

function isLive(row: { revoked_at: string | null; expires_at: string | null }): boolean {
  return row.revoked_at === null && (row.expires_at === null || Date.parse(row.expires_at) > Date.now());
}

async function countLiveKeys(userId: string): Promise<number> {
  const rows = unwrapRows(await svc().from("api_keys").select("revoked_at, expires_at").eq("user_id", userId).is("revoked_at", null), "count API keys");
  return rows.filter(isLive).length;
}

/**
 * Create a key for the signed-in customer. Only a browser session can do this (a key cannot mint
 * keys). The full key is in the result exactly once.
 */
export async function createApiKey(actor: Actor, input: unknown): Promise<CreateApiKeyResult> {
  if (actor.via !== "session") return { ok: false, code: "forbidden", message: "Sign in to the app to create API keys." };
  if (!actor.emailVerified) return { ok: false, code: "email_unverified", message: "Confirm your email address before creating API keys." };

  const parsed = createSchema.safeParse(input);
  if (!parsed.success) {
    const fieldErrors: Record<string, string> = {};
    for (const issue of parsed.error.issues) {
      const field = typeof issue.path[0] === "string" ? issue.path[0] : "form";
      if (!(field in fieldErrors)) fieldErrors[field] = issue.message;
    }
    return { ok: false, code: "invalid", message: "Please check the highlighted fields.", fieldErrors };
  }

  // Each new key used to start a fresh request counter; requests are now counted per account,
  // and creating keys is limited as well (finding 10).
  let created: LimitResult;
  try {
    created = await takeLimit(buckets.apiKeyCreate(actor.userId), AUTH_LIMITS.apiKeyCreatePerUser);
  } catch {
    return { ok: false, code: "unavailable", message: "We could not create a key just now. Please try again in a moment." };
  }
  if (!created.allowed) {
    return { ok: false, code: "rate_limited", message: "You have created a lot of keys in the last hour. Please try again later." };
  }

  const limitMessage = `You already have ${MAX_LIVE_API_KEYS} active keys. Revoke one you no longer use, then try again.`;
  if ((await countLiveKeys(actor.userId)) >= MAX_LIVE_API_KEYS) return { ok: false, code: "limit_reached", message: limitMessage };

  const generated = generateApiKey();
  const db = svc();
  const row = unwrapOne(
    await db
      .from("api_keys")
      .insert({
        user_id: actor.userId,
        name: parsed.data.name,
        prefix: generated.prefix,
        key_hash: generated.hash,
        scopes: parsed.data.scopes,
        created_via: parsed.data.createdVia,
        expires_at: parsed.data.expiresAt ? parsed.data.expiresAt.toISOString() : null,
      })
      .select(SUMMARY_COLUMNS)
      .single(),
    "create API key",
  );

  // Two requests at the same moment could both pass the first count: whoever went over the limit steps back.
  if ((await countLiveKeys(actor.userId)) > MAX_LIVE_API_KEYS) {
    await db.from("api_keys").delete().eq("id", row.id).eq("user_id", actor.userId);
    return { ok: false, code: "limit_reached", message: limitMessage };
  }

  await audit(actor.userId, "api_key.create", row.id, { prefix: row.prefix, scopes: row.scopes, via: row.created_via });
  return { ok: true, key: generated.key, apiKey: toSummary(row) };
}

/** The customer's own keys, newest first, including revoked ones. Never the key or its hash. */
export async function listApiKeys(actor: Actor): Promise<ApiKeySummary[]> {
  const rows = unwrapRows(
    await actor.db.from("api_keys").select(SUMMARY_COLUMNS).eq("user_id", actor.userId).order("created_at", { ascending: false }),
    "list API keys",
  );
  return rows.map(toSummary);
}

/** Revoke one of the customer's own keys, effective immediately. Someone else's key id behaves as "not found". */
export async function revokeApiKey(actor: Actor, keyId: string): Promise<{ ok: true } | { ok: false; code: "forbidden" | "not_found"; message: string }> {
  if (actor.via !== "session") return { ok: false, code: "forbidden", message: "Sign in to the app to manage API keys." };
  const notFound = { ok: false, code: "not_found", message: "That API key could not be found." } as const;
  if (typeof keyId !== "string" || !UUID.test(keyId)) return notFound;

  const db = svc();
  const revoked = unwrapRows(
    await db.from("api_keys").update({ revoked_at: new Date().toISOString() }).eq("id", keyId).eq("user_id", actor.userId).is("revoked_at", null).select("id, prefix"),
    "revoke API key",
  );
  const first = revoked[0];
  if (first) {
    await audit(actor.userId, "api_key.revoke", first.id, { prefix: first.prefix });
    return { ok: true };
  }
  // Nothing changed: either it is not this customer's key, or it was revoked before.
  const existing = unwrapRows(await db.from("api_keys").select("id").eq("id", keyId).eq("user_id", actor.userId), "load API key");
  return existing.length > 0 ? { ok: true } : notFound;
}

/** The key presented with a request: `Authorization: Bearer <key>` or `x-api-key: <key>`. */
function presentedKey(headers: Headers): string | null {
  const authorization = headers.get("authorization");
  if (authorization) {
    const match = /^Bearer\s+(\S+)\s*$/i.exec(authorization);
    if (match?.[1]) return match[1];
  }
  const header = headers.get("x-api-key");
  return header ? header.trim() : null;
}

const ACCOUNT_CACHE_MS = 60_000;
const accountCache = new Map<string, { at: number; account: AccountInfo | null }>();

/**
 * The key's account, cached for a minute. Null: the account does not exist. Throws when the auth
 * server could not answer: that is never cached, and never answered as "key not valid".
 */
async function accountOf(userId: string): Promise<AccountInfo | null> {
  const cached = accountCache.get(userId);
  if (cached && Date.now() - cached.at < ACCOUNT_CACHE_MS) return cached.account;
  const result = await lookupAccount(userId);
  if (result.status === "error") throw new Error("account lookup failed");
  const account = result.status === "found" ? result.account : null;
  if (accountCache.size > 5000) accountCache.clear();
  accountCache.set(userId, { at: Date.now(), account });
  return account;
}

const rateLimits = new WeakMap<Actor, LimitResult>();

/** The per-minute limit state of an API-key request, for the X-RateLimit-* response headers. */
export function apiRateLimit(actor: Actor): { limit: number; remaining: number; resetAt: Date } | null {
  const state = rateLimits.get(actor);
  return state ? { limit: state.limit, remaining: state.remaining, resetAt: state.resetAt } : null;
}

const INVALID_KEY = "That API key is not valid. Check that you copied the whole key.";

/**
 * Authenticate an API request and require a scope.
 *
 * Throws `ApiError`: 401 (missing, unknown, revoked or expired key), 403 (the key lacks `scope`),
 * 429 (more than the allowed requests per minute for the key's ACCOUNT, all its keys together, or
 * too many keys that do not work from one address), 503 (the check itself failed, including when
 * the auth server could not say whether the account exists; that answer is never cached).
 * The returned Actor reads through the service client, so every data function must filter by
 * `actor.userId`; it is never an operator, whatever the account's role.
 */
export async function actorFromApiKey(request: Request, scope: ApiKeyScope): Promise<Actor> {
  const key = presentedKey(request.headers);
  if (!key) throw ApiError.unauthorized();
  if (!isApiKeyFormat(key)) throw ApiError.unauthorized(INVALID_KEY);

  const busy = () => new ApiError(503, "unavailable", "We could not check your API key just now. Please try again in a moment.");
  const ip = clientIp(request.headers);
  /** A key that does not work: counted per visitor address, so guessing keys is limited too. */
  const refuse = async (error: ApiError): Promise<never> => {
    let failures: LimitResult;
    try {
      failures = await takeLimit(buckets.apiBadKeyIp(ip), AUTH_LIMITS.apiBadKeyPerIp);
    } catch {
      throw busy();
    }
    if (!failures.allowed) {
      throw ApiError.rateLimited(failures.retryAfterSeconds, `Too many requests with keys that do not work. Please try again in ${failures.retryAfterSeconds} seconds.`);
    }
    throw error;
  };

  const db = svc();
  const hash = hashApiKey(key);
  const found = await db.from("api_keys").select("id, user_id, key_hash, scopes, expires_at, revoked_at, last_used_at").eq("key_hash", hash).maybeSingle();
  if (found.error) throw busy();
  const row = found.data;
  if (!row || !sameHash(row.key_hash, hash)) return refuse(ApiError.unauthorized(INVALID_KEY));
  if (row.revoked_at) return refuse(ApiError.unauthorized("This API key has been revoked. Create a new one in the app."));
  if (row.expires_at && Date.parse(row.expires_at) <= Date.now()) return refuse(ApiError.unauthorized("This API key has expired. Create a new one in the app."));

  // Counted per account, whichever of its keys is used (finding 10).
  let limit: LimitResult;
  try {
    const policy = await getPolicy();
    limit = await takeLimit(buckets.apiAccount(row.user_id), { limit: policy.usage.apiRequestsPerMinute, windowSeconds: 60 });
  } catch {
    throw busy();
  }
  if (!limit.allowed) {
    throw ApiError.rateLimited(limit.retryAfterSeconds, `Your account can make ${limit.limit} API requests a minute. Please try again in ${limit.retryAfterSeconds} seconds.`);
  }

  if (!row.scopes.includes(scope)) {
    throw ApiError.forbidden(`This API key does not have the “${scope}” permission. Create a key that includes it.`);
  }

  let account: AccountInfo | null;
  try {
    account = await accountOf(row.user_id);
  } catch {
    throw busy();
  }
  if (!account || account.disabled) return refuse(ApiError.unauthorized(INVALID_KEY));

  if (!row.last_used_at || Date.now() - Date.parse(row.last_used_at) > 60_000) {
    await db.from("api_keys").update({ last_used_at: new Date().toISOString() }).eq("id", row.id);
  }

  const actor: Actor = {
    userId: row.user_id,
    email: account.email,
    emailVerified: account.emailVerified,
    isAdmin: false,
    via: "api_key",
    scopes: row.scopes.filter(isScope),
    db,
  };
  rateLimits.set(actor, limit);
  return actor;
}
