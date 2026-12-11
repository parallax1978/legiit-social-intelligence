/**
 * X post ids are "snowflakes": the publish time is encoded in the id itself.
 * This gives a publication timestamp that is deterministic and cannot be invented
 * by a model: (id >> 22) + epoch, in milliseconds.
 */

const X_EPOCH_MS = 1288834974657n; // 2010-11-04T01:42:54.657Z
const FIRST_SNOWFLAKE = 29700859247n; // ids below this predate snowflakes

export type ParsedPostUrl = { id: string; handle: string | null };

const HANDLE_RE = /^[A-Za-z0-9_]{1,15}$/;
const RESERVED_PATHS = new Set(["i", "home", "explore", "search", "notifications", "messages", "settings", "intent", "share", "hashtag"]);

/** Parse a post URL on x.com / twitter.com. Returns null for anything that is not a post URL. */
export function parsePostUrl(input: string): ParsedPostUrl | null {
  if (typeof input !== "string") return null;
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase().replace(/^(www\.|mobile\.|m\.)/, "");
  if (host !== "x.com" && host !== "twitter.com") return null;

  const parts = url.pathname.split("/").filter(Boolean);
  // /{handle}/status/{id}  |  /i/status/{id}  |  /i/web/status/{id}
  const idx = parts.findIndex((p) => p === "status" || p === "statuses");
  if (idx < 1 || idx + 1 >= parts.length) return null;
  const id = parts[idx + 1];
  if (!isValidPostId(id)) return null;

  const first = parts[0];
  const handle = idx === 1 && HANDLE_RE.test(first) && !RESERVED_PATHS.has(first.toLowerCase()) ? first : null;
  return { id, handle };
}

export function isValidHandle(handle: unknown): handle is string {
  return typeof handle === "string" && HANDLE_RE.test(handle);
}

/** Strip a leading @ and surrounding whitespace; returns null when the result is not a valid handle. */
export function normalizeHandle(input: unknown): string | null {
  if (typeof input !== "string") return null;
  let h = input.trim();
  const fromUrl = /^https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})(?:[/?#].*)?$/i.exec(h);
  if (fromUrl) h = fromUrl[1];
  h = h.replace(/^@+/, "");
  return HANDLE_RE.test(h) && !RESERVED_PATHS.has(h.toLowerCase()) ? h : null;
}

export function isValidPostId(id: unknown): id is string {
  if (typeof id !== "string" || !/^[0-9]{5,25}$/.test(id)) return false;
  try {
    return BigInt(id) >= FIRST_SNOWFLAKE;
  } catch {
    return false;
  }
}

/** Publication time encoded in a post id, or null if the id is not a snowflake. */
export function postIdToDate(id: string): Date | null {
  if (!isValidPostId(id)) return null;
  const ms = (BigInt(id) >> 22n) + X_EPOCH_MS;
  const n = Number(ms);
  if (!Number.isFinite(n)) return null;
  return new Date(n);
}

/**
 * True when the id decodes to a plausible publish time: after X's snowflake epoch and
 * not in the future (allowing small clock skew). Fabricated ids usually fail this.
 */
export function isPlausiblePostId(id: string, now: Date = new Date(), skewMs = 5 * 60_000): boolean {
  const d = postIdToDate(id);
  if (!d) return false;
  return d.getTime() <= now.getTime() + skewMs && d.getTime() >= Number(X_EPOCH_MS);
}

export function canonicalPostUrl(handle: string | null, id: string): string {
  return handle ? `https://x.com/${handle}/status/${id}` : `https://x.com/i/status/${id}`;
}

export function profileUrl(handle: string): string {
  return `https://x.com/${handle}`;
}
