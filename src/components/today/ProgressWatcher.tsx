"use client";

import { useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { PROGRESS_ENDPOINT, type TodayProgress } from "./progress";

/** Checks quickly at first, then less often; stops after a long while (the page still works). */
const DELAYS_MS = [5_000, 8_000, 12_000, 20_000, 30_000, 60_000];
const GIVE_UP_AFTER_MS = 45 * 60_000;

function isProgress(value: unknown): value is TodayProgress {
  return typeof value === "object" && value !== null && typeof (value as { signature?: unknown }).signature === "string";
}

/**
 * While topics are being set up or researched, checks how they are coming along and reloads the
 * dashboard's data when something changed (a topic became ready, a description turned into
 * topics). Only while the tab is visible. Renders nothing.
 */
export function ProgressWatcher({ signature }: { signature: string }) {
  const router = useRouter();
  const current = useRef(signature);

  useEffect(() => {
    current.current = signature;
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;
    const startedAt = performance.now();

    const schedule = () => {
      if (stopped || performance.now() - startedAt > GIVE_UP_AFTER_MS) return;
      const delay = DELAYS_MS[Math.min(attempt, DELAYS_MS.length - 1)];
      attempt += 1;
      timer = setTimeout(check, delay);
    };

    const check = async () => {
      if (document.visibilityState !== "visible") return; // resumed by the visibility listener
      try {
        const response = await fetch(PROGRESS_ENDPOINT, { cache: "no-store", headers: { accept: "application/json" } });
        if (response.ok) {
          const body: unknown = await response.json();
          if (!stopped && isProgress(body) && body.signature !== current.current) {
            stopped = true;
            router.refresh();
            return;
          }
        } else if (response.status === 401) {
          stopped = true;
          router.refresh();
          return;
        }
      } catch {
        // A network hiccup: try again later.
      }
      schedule();
    };

    const onVisible = () => {
      if (document.visibilityState !== "visible" || stopped) return;
      if (timer) clearTimeout(timer);
      attempt = 0;
      void check();
    };

    document.addEventListener("visibilitychange", onVisible);
    schedule();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [signature, router]);

  return null;
}
