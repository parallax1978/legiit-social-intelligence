import "server-only";
import { env } from "@/lib/env";
import { DbError, svc, unwrap } from "@/lib/supabase/service";
import { bucketKey, clientIp as clientIpFrom, emailBucketKey, ipBucketKey, ipLimitKey } from "./ip";
import { callIntelFunction } from "./rpc";

export { UNKNOWN_IP, ipLimitKey, normalizeIp } from "./ip";

/**
 * Rate limits: fixed-window counters kept in Postgres (intel.take_rate_limit), so they hold across
 * every server instance. Buckets never contain an email address or an IP address in the clear.
 * Windows older than two days are deleted by `intel.purge_rate_limits()` (housekeeping).
 */

export type LimitRule = { limit: number; windowSeconds: number };

export type LimitResult = {
  allowed: boolean;
  limit: number;
  used: number;
  remaining: number;
  /** When the current window ends and the counter starts again. */
  resetAt: Date;
  /** Whole seconds until `resetAt`, at least 1. */
  retryAfterSeconds: number;
};

/**
 * Limits of the account flows. Operator policy (`usage.signupsPerIpPerHour`,
 * `usage.apiRequestsPerMinute`) covers sign-up per address and API requests, and
 * `env.authBudget()` the app-wide caps on auth-server calls; these are the rest.
 */
export const AUTH_LIMITS = {
  signUpPerEmail: { limit: 4, windowSeconds: 3600 },
  signInPerIp: { limit: 30, windowSeconds: 900 },
  /** Wrong passwords for one address from one network. */
  signInPerEmailNetwork: { limit: 8, windowSeconds: 900 },
  /** Wrong passwords for one address from anywhere: higher, so one stranger cannot lock the owner out. */
  signInPerEmail: { limit: 40, windowSeconds: 900 },
  forgotPerIp: { limit: 10, windowSeconds: 3600 },
  forgotPerEmail: { limit: 3, windowSeconds: 3600 },
  resendPerIp: { limit: 10, windowSeconds: 3600 },
  resendPerEmail: { limit: 3, windowSeconds: 3600 },
  /** Every account email to one address (confirmation, password, "you already have an account"), per day. */
  mailPerRecipient: { limit: 8, windowSeconds: 86_400 },
  confirmPerIp: { limit: 30, windowSeconds: 600 },
  passwordCheckPerUser: { limit: 5, windowSeconds: 900 },
  passwordUpdatePerUser: { limit: 5, windowSeconds: 900 },
  /** Unsubscribe requests whose token is not valid. Valid tokens are never limited. */
  unsubscribeInvalidPerIp: { limit: 30, windowSeconds: 600 },
  referralVisitPerIp: { limit: 20, windowSeconds: 3600 },
  apiKeyCreatePerUser: { limit: 10, windowSeconds: 3600 },
  /** Requests with an API key that does not exist, is revoked or expired, per visitor address. */
  apiBadKeyPerIp: { limit: 30, windowSeconds: 600 },
} as const satisfies Record<string, LimitRule>;

export type AuthLimits = { [K in keyof typeof AUTH_LIMITS]: LimitRule };

function secondsUntil(resetAt: Date, windowSeconds: number): number {
  const seconds = Math.ceil((resetAt.getTime() - Date.now()) / 1000);
  return Math.min(Math.max(seconds, 1), Math.max(windowSeconds, 1));
}

/**
 * Atomically take `cost` units from a bucket. A refused request consumes nothing.
 * Throws when the counter cannot be reached: callers that guard a sensitive action must treat
 * that as "not allowed".
 */
export async function takeLimit(bucket: string, opts: { limit: number; windowSeconds: number; cost?: number }): Promise<LimitResult> {
  const rows = unwrap(
    await svc().rpc("take_rate_limit", {
      p_bucket: bucket,
      p_window_seconds: opts.windowSeconds,
      p_limit: opts.limit,
      p_cost: opts.cost ?? 1,
    }),
    "rate limit",
  );
  const row = rows?.[0];
  if (!row) throw new DbError("rate limit: no result", null);
  const resetAt = new Date(row.reset_at);
  return {
    allowed: row.allowed,
    limit: opts.limit,
    used: row.used,
    remaining: row.remaining,
    resetAt,
    retryAfterSeconds: secondsUntil(resetAt, opts.windowSeconds),
  };
}

/** Read a bucket without consuming anything. */
export async function peekLimit(bucket: string, opts: { limit: number; windowSeconds: number }): Promise<LimitResult> {
  const used = unwrap(await svc().rpc("peek_rate_limit", { p_bucket: bucket, p_window_seconds: opts.windowSeconds }), "rate limit") ?? 0;
  const windowMs = opts.windowSeconds * 1000;
  const resetAt = new Date((Math.floor(Date.now() / windowMs) + 1) * windowMs);
  return {
    allowed: used < opts.limit,
    limit: opts.limit,
    used,
    remaining: Math.max(opts.limit - used, 0),
    resetAt,
    retryAfterSeconds: secondsUntil(resetAt, opts.windowSeconds),
  };
}

/**
 * The visitor's address. Client-address headers are trusted only on Vercel, which sets them
 * itself (`x-vercel-forwarded-for`, then `x-real-ip`, then the first `x-forwarded-for` entry);
 * anywhere else every visitor shares the bucket "unknown". See `clientIp` in ./ip.ts.
 */
export function clientIp(headers: { get(name: string): string | null }): string {
  return clientIpFrom(headers, env.onVercel());
}

/** A short keyed hash (HMAC-SHA256, 128 bits kept), so buckets cannot be turned back into addresses. */
export function hashForBucket(value: string): string {
  return bucketKey(env.appSecret(), value);
}

function emailKey(email: string): string {
  return emailBucketKey(env.appSecret(), email);
}

function ipKey(ip: string): string {
  return ipBucketKey(env.appSecret(), ip);
}

/**
 * Bucket names. Emails and IP addresses are always hashed; account and key ids are not secret.
 * `scope` (app-wide caps only) lets tests use a bucket of their own; production passes nothing.
 */
export const buckets = {
  signUpIp: (ip: string) => `signup:ip:${ipKey(ip)}`,
  signUpEmail: (email: string) => `signup:email:${emailKey(email)}`,
  signInIp: (ip: string) => `signin:ip:${ipKey(ip)}`,
  signInEmail: (email: string) => `signin:email:${emailKey(email)}`,
  signInEmailNetwork: (email: string, ip: string) => `signin:email-net:${hashForBucket(`email-net|${email.trim().toLowerCase()}|${ipLimitKey(ip)}`)}`,
  /** Password sign-ins of the whole application (every password check reaches the auth server). */
  signInAll: (scope = "") => `signin:all${scope ? `:${scope}` : ""}`,
  /** Email-link verifications of the whole application. */
  verifyAll: (scope = "") => `verify:all${scope ? `:${scope}` : ""}`,
  forgotIp: (ip: string) => `forgot:ip:${ipKey(ip)}`,
  forgotEmail: (email: string) => `forgot:email:${emailKey(email)}`,
  resendIp: (ip: string) => `resend:ip:${ipKey(ip)}`,
  resendEmail: (email: string) => `resend:email:${emailKey(email)}`,
  mailTo: (email: string) => `mail:to:${emailKey(email)}`,
  confirmIp: (ip: string) => `confirm:ip:${ipKey(ip)}`,
  unsubscribeInvalidIp: (ip: string) => `unsub:bad:ip:${ipKey(ip)}`,
  referralVisitIp: (ip: string) => `refvisit:ip:${ipKey(ip)}`,
  passwordCheck: (userId: string) => `pwcheck:user:${userId}`,
  passwordUpdate: (userId: string) => `pwupdate:user:${userId}`,
  /** API requests of one account, whichever of its keys is used. */
  apiAccount: (userId: string) => `api:user:${userId}`,
  apiKeyCreate: (userId: string) => `apikey:create:user:${userId}`,
  apiBadKeyIp: (ip: string) => `api:badkey:ip:${ipKey(ip)}`,
  /** Per-key counter of an earlier version; still listed so account deletion removes old rows by exact name. */
  apiKey: (keyId: string) => `api:key:${keyId}`,
  usage: (kind: string, userId: string) => `usage:${kind}:user:${userId}`,
  /** Topics a customer added by typing (daily). */
  topicAdditions: (userId: string) => `topics:add:user:${userId}`,
  /** Bio-code checks when a creator verifies their account. */
  verifyBio: (userId: string) => `verify-bio:user:${userId}`,
  /** Reads of posts a customer saved by link that were not in the library yet (daily). */
  saveRead: (userId: string) => `save-read:user:${userId}`,
  /** Look-ups of creators a customer added to a watchlist (daily). */
  watchRead: (userId: string) => `watch-read:user:${userId}`,
} as const;

/**
 * Every bucket name that belongs to one account and can be named exactly, for account deletion.
 * Buckets keyed by address and network together cannot be listed; they hold only a hash and a
 * count, and are deleted with every other window after two days.
 */
export function accountBucketNames(account: { userId: string; email: string | null; apiKeyIds: string[]; usageKinds: readonly string[] }): string[] {
  const names = [
    buckets.passwordCheck(account.userId),
    buckets.passwordUpdate(account.userId),
    buckets.apiAccount(account.userId),
    buckets.apiKeyCreate(account.userId),
    buckets.topicAdditions(account.userId),
    buckets.verifyBio(account.userId),
    buckets.saveRead(account.userId),
    buckets.watchRead(account.userId),
    ...account.usageKinds.map((kind) => buckets.usage(kind, account.userId)),
    ...account.apiKeyIds.map((id) => buckets.apiKey(id)),
  ];
  if (account.email) {
    names.push(
      buckets.signUpEmail(account.email),
      buckets.signInEmail(account.email),
      buckets.forgotEmail(account.email),
      buckets.resendEmail(account.email),
      buckets.mailTo(account.email),
    );
  }
  return names;
}

/**
 * Housekeeping: delete rate-limit windows that started more than two days ago
 * (`intel.purge_rate_limits`, batched in the database). Returns the number of rows deleted.
 */
export async function purgeOldRateLimits(maxRows = 200_000): Promise<number> {
  const deleted = await callIntelFunction("purge_rate_limits", { p_max_rows: maxRows });
  return typeof deleted === "number" ? deleted : 0;
}
