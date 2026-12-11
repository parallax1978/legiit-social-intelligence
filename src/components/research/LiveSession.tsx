"use client";

import { createContext, use, useEffect, useRef, useState, useTransition, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import type { ProgressStep, RunPhase, RunStatus } from "@/lib/research/types";

/**
 * Keeps a conversation page current while something in it is being worked on (research, a
 * follow-up answer, a draft). It checks the conversation's status every few seconds: progress
 * lines update in place, and when anything else changes (a report is ready, an answer arrived) the
 * page fetches a fresh render — never a full reload. Checking pauses while the tab is hidden and
 * stops when nothing is left in progress.
 */

export type LiveRun = {
  id: string;
  status: RunStatus;
  phase: RunPhase;
  round: number;
  progress: ProgressStep[];
  startedAt: string | null;
  createdAt: string;
};

type LiveState = {
  runs: Readonly<Record<string, LiveRun>>;
  /** Checking stopped after a long time; the customer can reload. */
  stalled: boolean;
  /** The last few checks failed (connection trouble); checking continues. */
  troubled: boolean;
};

const LiveContext = createContext<LiveState>({ runs: {}, stalled: false, troubled: false });

const DELAYS_MS = [2_000, 2_500, 3_000, 4_000, 5_000];
const GIVE_UP_AFTER_MS = 50 * 60_000;
const TROUBLE_AFTER = 3;

function parseRun(value: unknown): LiveRun | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.id !== "string" || typeof v.status !== "string" || typeof v.phase !== "string" || typeof v.round !== "number" || !Array.isArray(v.progress)) return null;
  const progress: ProgressStep[] = [];
  for (const raw of v.progress) {
    if (typeof raw !== "object" || raw === null) continue;
    const s = raw as Record<string, unknown>;
    if (typeof s.key !== "string" || typeof s.label !== "string" || typeof s.status !== "string") continue;
    if (s.status !== "active" && s.status !== "done" && s.status !== "skipped" && s.status !== "failed") continue;
    progress.push({ key: s.key, label: s.label, status: s.status, detail: typeof s.detail === "string" ? s.detail : null, at: typeof s.at === "string" ? s.at : "" });
  }
  return {
    id: v.id,
    status: v.status as RunStatus,
    phase: v.phase as RunPhase,
    round: v.round,
    progress,
    startedAt: typeof v.startedAt === "string" ? v.startedAt : null,
    createdAt: typeof v.createdAt === "string" ? v.createdAt : "",
  };
}

function parseBody(value: unknown): { active: boolean; signature: string; runs: LiveRun[] } | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.active !== "boolean" || typeof v.signature !== "string" || !Array.isArray(v.runs)) return null;
  return { active: v.active, signature: v.signature, runs: v.runs.map(parseRun).filter((r): r is LiveRun => r !== null) };
}

export function LiveSession({ sessionId, signature, active, children }: { sessionId: string; signature: string; active: boolean; children: ReactNode }) {
  const router = useRouter();
  const [, startTransition] = useTransition();
  const [runs, setRuns] = useState<Record<string, LiveRun>>({});
  const [stalled, setStalled] = useState(false);
  const [troubled, setTroubled] = useState(false);
  // What the current render shows; a check that reports something else asks for a fresh render.
  const shown = useRef(signature);

  useEffect(() => {
    shown.current = signature;
  }, [signature]);

  useEffect(() => {
    if (!active) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;
    let failures = 0;
    let requestedFor: string | null = null;
    const startedAt = performance.now();

    const schedule = () => {
      if (stopped) return;
      if (performance.now() - startedAt > GIVE_UP_AFTER_MS) {
        setStalled(true);
        return;
      }
      timer = setTimeout(check, DELAYS_MS[Math.min(attempt, DELAYS_MS.length - 1)]);
      attempt += 1;
    };

    const check = async () => {
      timer = null;
      if (stopped || document.visibilityState !== "visible") return;
      try {
        const response = await fetch(`/api/app/research/${encodeURIComponent(sessionId)}`, { cache: "no-store", headers: { accept: "application/json" } });
        if (stopped) return;
        if (response.status === 401 || response.status === 404) {
          stopped = true;
          startTransition(() => router.refresh());
          return;
        }
        const body = response.ok ? parseBody(await response.json()) : null;
        if (stopped) return;
        if (body) {
          failures = 0;
          setTroubled(false);
          setRuns(Object.fromEntries(body.runs.map((r) => [r.id, r])));
          if (body.signature !== shown.current && body.signature !== requestedFor) {
            requestedFor = body.signature;
            startTransition(() => router.refresh());
          }
          if (!body.active && body.signature === shown.current) {
            stopped = true;
            return;
          }
        } else {
          failures += 1;
        }
      } catch {
        failures += 1;
      }
      if (failures >= TROUBLE_AFTER) setTroubled(true);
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
  }, [active, sessionId, router]);

  return <LiveContext value={{ runs, stalled, troubled }}>{children}</LiveContext>;
}

/** The latest polled state of one live investigation, or null before the first check. */
export function useLiveRun(runId: string): LiveRun | null {
  return use(LiveContext).runs[runId] ?? null;
}

export function useLiveHealth(): { stalled: boolean; troubled: boolean } {
  const { stalled, troubled } = use(LiveContext);
  return { stalled, troubled };
}
