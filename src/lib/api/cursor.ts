/**
 * Page cursors of the library search (GET /posts): the position after the last post of a page,
 * by score (descending) and id (ascending). Opaque to callers: base64url JSON with a version.
 *
 * Pure: no I/O.
 */

export type LibraryCursor = { score: number; id: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function encodeLibraryCursor(cursor: LibraryCursor): string {
  return Buffer.from(JSON.stringify({ v: 1, s: cursor.score, i: cursor.id }), "utf8").toString("base64url");
}

/** The position a cursor stands for, or null when it is not one of ours. */
export function decodeLibraryCursor(value: string): LibraryCursor | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 400 || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const { v, s, i } = parsed as Record<string, unknown>;
    if (v !== 1 || typeof s !== "number" || !Number.isFinite(s) || typeof i !== "string" || !UUID.test(i)) return null;
    return { score: s, id: i.toLowerCase() };
  } catch {
    return null;
  }
}
