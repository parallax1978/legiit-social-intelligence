"use client";

import { useState, useTransition } from "react";
import { cancelRunAction } from "@/app/(app)/research/actions";
import { ProgressSteps } from "@/components/ui/ProgressSteps";
import { Notice } from "@/components/ui/Basics";
import { Button } from "@/components/ui/Button";
import { TimeAgo } from "@/components/ui/Small";
import { DEPTH_LABEL, type ResearchDepth } from "@/lib/research/views";
import { cn } from "@/lib/ui/cn";
import { useLiveHealth, useLiveRun, type LiveRun } from "./LiveSession";
import { buildTimeline, type Timeline } from "./progress";
import { DEPTH_TIME } from "./wording";

/** The search angles of each round, under the timeline. */
export function AngleList({ timeline, className }: { timeline: Timeline; className?: string }) {
  if (timeline.angles.length === 0) return null;
  const total = timeline.angles.reduce((n, r) => n + r.steps.length, 0);
  const rounds = timeline.angles.length;
  return (
    <details className={cn("group/angles rounded-md border border-line bg-sunken/60 px-4 py-3", className)} open={timeline.searching || undefined}>
      <summary className="flex cursor-pointer list-none items-center gap-2 rounded-xs text-small font-medium text-muted hover:text-fg">
        <svg viewBox="0 0 12 12" className="size-3 shrink-0 transition-transform duration-150 group-open/angles:rotate-90" aria-hidden="true">
          <path d="M4.2 2.5 7.8 6 4.2 9.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        {total === 1 ? "The search angle we used" : `The ${total} search angles we used`}
      </summary>
      <div className="mt-4 flex flex-col gap-5">
        {timeline.angles.map((round) => (
          <div key={round.round}>
            {rounds > 1 ? <p className="mb-3 text-label uppercase text-subtle">{round.round === 1 ? "First search" : `Search ${round.round}`}</p> : null}
            <ProgressSteps steps={round.steps} />
          </div>
        ))}
      </div>
    </details>
  );
}

/**
 * Research in progress: what has been done so far, what is happening now, and a way to stop it.
 * Starts from the server render and follows the page's live checks.
 */
export function LiveRunProgress({ initial, depth }: { initial: LiveRun; depth: ResearchDepth }) {
  const polled = useLiveRun(initial.id);
  const { stalled, troubled } = useLiveHealth();
  const run = polled ?? initial;
  const timeline = buildTimeline(run);
  const [pending, startTransition] = useTransition();
  const [message, setMessage] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);

  const stop = () => {
    setMessage(null);
    startTransition(async () => {
      const result = await cancelRunAction(initial.id);
      if (!result.ok) setMessage(result.message ?? null);
      setConfirming(false);
    });
  };

  return (
    <section aria-label="Research in progress" className="rounded-lg border border-line bg-surface p-5 sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
        <div className="min-w-0">
          <p className="flex items-center gap-2.5 font-medium text-fg">
            <span aria-hidden="true" className="inline-block size-2 shrink-0 animate-pulse-dot rounded-full bg-accent" />
            Researching now
          </p>
          <p className="mt-1 text-small text-muted">
            {DEPTH_LABEL[depth]} · {DEPTH_TIME[depth].toLowerCase()} · <TimeAgo value={run.startedAt ?? run.createdAt} prefix="started" />
          </p>
        </div>
        {confirming ? (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-small text-muted">Stop this research?</span>
            <Button variant="danger" size="sm" onClick={stop} pending={pending}>
              Stop research
            </Button>
            <Button variant="quiet" size="sm" onClick={() => setConfirming(false)} disabled={pending}>
              Keep going
            </Button>
          </div>
        ) : (
          <Button variant="quiet" size="sm" onClick={() => setConfirming(true)}>
            Stop
          </Button>
        )}
      </div>

      <ProgressSteps steps={timeline.steps} className="mt-6" />
      <AngleList timeline={timeline} className="mt-5" />

      <p className="mt-5 text-small text-muted">You can leave this page: your report will be here when it is ready.</p>
      {message ? (
        <p role="alert" className="mt-3 text-small text-danger">
          {message}
        </p>
      ) : null}
      {stalled ? (
        <Notice tone="caution" className="mt-4" title="This is taking longer than usual">
          Reload the page to check on it. Research that runs very long is finished with whatever evidence was gathered.
        </Notice>
      ) : troubled ? (
        <Notice tone="neutral" className="mt-4">
          We can&apos;t check on your research just now. We&apos;ll keep trying; nothing is lost.
        </Notice>
      ) : null}
    </section>
  );
}
