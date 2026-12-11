"use client";

import { useEffect } from "react";
import { SEEN_COOKIE, SEEN_COOKIE_MAX_AGE, SEEN_COOKIE_PATH, recordVisit } from "./seen";

function readCookie(name: string): string | null {
  const match = document.cookie.split("; ").find((part) => part.startsWith(`${name}=`));
  if (!match) return null;
  try {
    return decodeURIComponent(match.slice(name.length + 1));
  } catch {
    return null;
  }
}

/**
 * Remembers, in this browser, that the customer looked at this watchlist at `seenAt` (when the page
 * was prepared), so the next visit can mark what is new. Writing it twice is harmless.
 */
export function MarkSeen({ listId, seenAt }: { listId: string; seenAt: string }) {
  useEffect(() => {
    const at = new Date(seenAt);
    if (!Number.isFinite(at.getTime())) return;
    const value = recordVisit(readCookie(SEEN_COOKIE), listId, at);
    const secure = window.location.protocol === "https:" ? "; secure" : "";
    // Only ids, digits, ":" and "." — valid in a cookie as they are.
    document.cookie = `${SEEN_COOKIE}=${value}; path=${SEEN_COOKIE_PATH}; max-age=${SEEN_COOKIE_MAX_AGE}; samesite=lax${secure}`;
  }, [listId, seenAt]);
  return null;
}
