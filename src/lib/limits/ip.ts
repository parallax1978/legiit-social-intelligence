import { createHmac } from "node:crypto";
import { isIP } from "node:net";

/**
 * Client addresses and hashed bucket keys.
 *
 * Pure: no I/O and no `server-only`, because `src/proxy.ts` uses it. The secret for `bucketKey`
 * is passed in by the caller.
 */

/** The bucket every visitor shares when no trustworthy client address is available. */
export const UNKNOWN_IP = "unknown";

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

type HeaderSource = { get(name: string): string | null };

/**
 * The visitor's address, for per-address limits.
 *
 * Client-address headers are only trustworthy when the platform in front of the application sets
 * them itself. On Vercel (`trustPlatformHeaders`, from `env.onVercel()`) that is, in order:
 * `x-vercel-forwarded-for`, `x-real-ip`, then the first entry of `x-forwarded-for` (Vercel
 * overwrites that header). Anywhere else any of them could be sent by the visitor, so nothing is
 * trusted and every visitor shares one bucket ("unknown"): the limits then act as site-wide limits.
 */
export function clientIp(headers: HeaderSource, trustPlatformHeaders: boolean): string {
  if (!trustPlatformHeaders) return UNKNOWN_IP;
  const vercel = headers.get("x-vercel-forwarded-for");
  if (vercel) {
    const first = normalizeIp(vercel.split(",")[0]);
    if (first) return first;
  }
  const real = normalizeIp(headers.get("x-real-ip"));
  if (real) return real;
  const forwarded = headers.get("x-forwarded-for");
  if (forwarded) {
    const first = normalizeIp(forwarded.split(",")[0]);
    if (first) return first;
  }
  return UNKNOWN_IP;
}

/**
 * What a per-address limit counts by: the address itself for IPv4, the /64 network for IPv6
 * (one visitor usually controls a whole /64, so counting single addresses would be easy to dodge).
 */
export function ipLimitKey(ip: string): string {
  const normalized = normalizeIp(ip);
  if (!normalized) return UNKNOWN_IP;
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

/** A short keyed hash (HMAC-SHA256, 128 bits kept), so bucket names cannot be turned back into addresses. */
export function bucketKey(secret: string, value: string): string {
  return createHmac("sha256", secret).update(`li.bucket.v1|${value}`).digest("hex").slice(0, 32);
}

/** The hashed key of a visitor address (IPv6 counted per /64). */
export function ipBucketKey(secret: string, ip: string): string {
  return bucketKey(secret, `ip|${ipLimitKey(ip)}`);
}

/** The hashed key of an email address. */
export function emailBucketKey(secret: string, email: string): string {
  return bucketKey(secret, `email|${email.trim().toLowerCase()}`);
}
