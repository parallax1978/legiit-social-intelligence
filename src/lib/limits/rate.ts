import "server-only";
import { createHmac } from "node:crypto";
import { isIP } from "node:net";
import { env } from "@/lib/env";
import { DbError, svc, unwrap } from "@/lib/supabase/service";

/**
 * Rate limits: fixed-window counters kept in Postgres (intel.take_rate_limit), so they hold across
 * every server instance. Buckets never contain an email address or an IP address in the clear.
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
 * `usage.apiRequestsPerMinute`) covers sign-up per IP and API requests; these are the rest.
 */
export const AUTH_LIMITS = {
  signUpPerEmail: { limit: 4, windowSeconds: 3600 },
  signInPerIp: { limit: 30, windowSeconds: 900 },
  signInPerEmail: { limit: 8, windowSeconds: 900 },
  forgotPerIp: { limit: 10, windowSeconds: 3600 },
  forgotPerEmail: { limit: 3, windowSeconds: 3600 },
  resendPerIp: { limit: 10, windowSeconds: 3600 },
  resendPerEmail: { limit: 3, windowSeconds: 3600 },
  confirmPerIp: { limit: 30, windowSeconds: 600 },
  passwordCheckPerUser: { limit: 5, windowSeconds: 900 },
  passwordUpdatePerUser: { limit: 5, windowSeconds: 900 },
  // Generous: one-click unsubscribes are posted by the mail provider's servers on behalf of many customers.
  unsubscribePerIp: { limit: 120, windowSeconds: 600 },
  referralVisitPerIp: { limit: 20, windowSeconds: 3600 },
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

/** A valid IPv4 or IPv6 address in canonical lower case, or null. Ports, brackets and zone ids are removed. */
export function normalizeIp(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  let value = raw.trim();
  if (value === "" || value.length > 100) return null;
  const bracketed = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(value);
  if (bracketed?.[1]) value = bracketed[1];
  else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d{1,5}$/.test(value)) value = value.slice(0, value.lastIndexOf(":"));
  const zone = value.indexOf("%");
  if (zone !== -1) value = value.slice(0, zone);
  const version = isIP(value);
  if (version === 4) return value;
  if (version === 6) {
    const lower = value.toLowerCase();
    const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(lower);
    if (mapped?.[1] && isIP(mapped[1]) === 4) return mapped[1];
    return lower;
  }
  return null;
}

/**
 * The visitor's address: the first hop of `x-forwarded-for` (the hosting platform overwrites this
 * header, so the first entry is the real client), then `x-real-ip`. "unknown" when neither is valid.
 */
export function clientIp(headers: { get(name: string): string | null }): string {
  const forwarded = headers.get("x-forwarded-for");
  if (forwarded) {
    const first = normalizeIp(forwarded.split(",")[0]);
    if (first) return first;
  }
  return normalizeIp(headers.get("x-real-ip")) ?? "unknown";
}

/**
 * What a per-address limit counts by: the address itself for IPv4, the /64 network for IPv6
 * (one visitor usually controls a whole /64, so counting single addresses would be easy to dodge).
 */
export function ipLimitKey(ip: string): string {
  const normalized = normalizeIp(ip);
  if (!normalized) return "unknown";
  if (isIP(normalized) !== 6) return normalized;
  let address = normalized;
  const lastColon = address.lastIndexOf(":");
  const tail = address.slice(lastColon + 1);
  if (tail.includes(".")) {
    const parts = tail.split(".").map((part) => Number(part));
    const high = (((parts[0] ?? 0) << 8) | (parts[1] ?? 0)).toString(16);
    const low = (((parts[2] ?? 0) << 8) | (parts[3] ?? 0)).toString(16);
    address = `${address.slice(0, lastColon + 1)}${high}:${low}`;
  }
  const [left = "", right] = address.split("::");
  const leftGroups = left === "" ? [] : left.split(":");
  const rightGroups = right === undefined || right === "" ? [] : right.split(":");
  const fill = right === undefined ? [] : new Array<string>(Math.max(8 - leftGroups.length - rightGroups.length, 0)).fill("0");
  const groups = [...leftGroups, ...fill, ...rightGroups];
  const prefix = groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, ""));
  return `${prefix.join(":")}::/64`;
}

/** A short keyed hash (HMAC-SHA256, 128 bits kept), so buckets cannot be turned back into addresses. */
export function hashForBucket(value: string): string {
  return createHmac("sha256", env.appSecret()).update(`li.bucket.v1|${value}`).digest("hex").slice(0, 32);
}

function emailKey(email: string): string {
  return hashForBucket(`email|${email.trim().toLowerCase()}`);
}

function ipKey(ip: string): string {
  return hashForBucket(`ip|${ipLimitKey(ip)}`);
}

/** Bucket names. Emails and IP addresses are always hashed; account and key ids are not secret. */
export const buckets = {
  signUpIp: (ip: string) => `signup:ip:${ipKey(ip)}`,
  signUpEmail: (email: string) => `signup:email:${emailKey(email)}`,
  signInIp: (ip: string) => `signin:ip:${ipKey(ip)}`,
  signInEmail: (email: string) => `signin:email:${emailKey(email)}`,
  forgotIp: (ip: string) => `forgot:ip:${ipKey(ip)}`,
  forgotEmail: (email: string) => `forgot:email:${emailKey(email)}`,
  resendIp: (ip: string) => `resend:ip:${ipKey(ip)}`,
  resendEmail: (email: string) => `resend:email:${emailKey(email)}`,
  confirmIp: (ip: string) => `confirm:ip:${ipKey(ip)}`,
  unsubscribeIp: (ip: string) => `unsub:ip:${ipKey(ip)}`,
  referralVisitIp: (ip: string) => `refvisit:ip:${ipKey(ip)}`,
  passwordCheck: (userId: string) => `pwcheck:user:${userId}`,
  passwordUpdate: (userId: string) => `pwupdate:user:${userId}`,
  apiKey: (keyId: string) => `api:key:${keyId}`,
  usage: (kind: string, userId: string) => `usage:${kind}:user:${userId}`,
} as const;
