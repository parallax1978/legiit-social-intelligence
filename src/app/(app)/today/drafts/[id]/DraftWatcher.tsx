"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

const DELAYS_MS = [2_500, 3_000, 4_000, 5_000, 8_000, 10_000];
const GIVE_UP_AFTER_MS = 20 * 60_000;

/** While a draft is being written, checks its status and reloads the page when it changes. */
export function DraftWatcher({ draftId }: { draftId: string }) {
  const router = useRouter();

  useEffect(() => {
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;
    const startedAt = performance.now();

    const schedule = () => {
      if (stopped || performance.now() - startedAt > GIVE_UP_AFTER_MS) return;
      timer = setTimeout(check, DELAYS_MS[Math.min(attempt, DELAYS_MS.length - 1)]);
      attempt += 1;
    };

    const check = async () => {
      if (document.visibilityState !== "visible") return;
      try {
        const response = await fetch(`/api/app/today/drafts/${encodeURIComponent(draftId)}`, { cache: "no-store", headers: { accept: "application/json" } });
        const body: unknown = response.ok ? await response.json() : null;
        const status = typeof body === "object" && body !== null ? (body as { status?: unknown }).status : null;
        if (!stopped && (response.status === 401 || response.status === 404 || (typeof status === "string" && status !== "pending"))) {
          stopped = true;
          router.refresh();
          return;
        }
      } catch {
        // Try again shortly.
      }
      schedule();
    };

    const onVisible = () => {
      if (document.visibilityState !== "visible" || stopped) return;
      if (timer) clearTimeout(timer);
      void check();
    };

    document.addEventListener("visibilitychange", onVisible);
    schedule();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [draftId, router]);

  return null;
}
