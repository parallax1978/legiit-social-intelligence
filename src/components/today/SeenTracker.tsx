"use client";

import { useEffect } from "react";
import { markSeenAction } from "@/app/(app)/today/actions";

const BATCH_DELAY_MS = 1200;
const MAX_BATCH = 100;

/**
 * Records which findings the customer has actually had on screen, so they stop being marked
 * "New" after a day. Findings are recorded once each, in small batches, without re-rendering
 * anything. Only findings rendered with `data-seen="false"` are watched.
 */
export function SeenTracker({ watchKey }: { watchKey: string }) {
  useEffect(() => {
    if (typeof IntersectionObserver === "undefined") return;
    const pending = new Set<string>();
    const recorded = new Set<string>();
    let timer: ReturnType<typeof setTimeout> | null = null;

    const flush = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      const batch = [...pending].slice(0, MAX_BATCH);
      for (const id of batch) pending.delete(id);
      if (batch.length > 0) void markSeenAction(batch).catch(() => undefined);
    };

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const id = entry.target instanceof HTMLElement ? entry.target.dataset.findingId : undefined;
          observer.unobserve(entry.target);
          if (!id || recorded.has(id)) continue;
          recorded.add(id);
          pending.add(id);
        }
        if (pending.size > 0) {
          if (timer) clearTimeout(timer);
          timer = setTimeout(flush, BATCH_DELAY_MS);
        }
      },
      { threshold: 0.4 },
    );

    for (const element of document.querySelectorAll<HTMLElement>('[data-finding-id][data-seen="false"]')) observer.observe(element);

    const onHidden = () => {
      if (document.visibilityState === "hidden") flush();
    };
    document.addEventListener("visibilitychange", onHidden);
    return () => {
      document.removeEventListener("visibilitychange", onHidden);
      observer.disconnect();
      flush();
    };
  }, [watchKey]);

  return null;
}
