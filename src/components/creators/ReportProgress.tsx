"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { Notice } from "@/components/ui/Basics";
import { ProgressSteps, type Step } from "@/components/ui/ProgressSteps";
import type { CreatorReportStatus } from "@/lib/creators/types";
import { REPORT_STAGES } from "./labels";

type Status = { status: CreatorReportStatus; stage: string | null };

const TERMINAL: readonly CreatorReportStatus[] = ["complete", "failed"];
/** After this long the page says plainly that it is taking longer than usual. */
const SLOW_AFTER_MS = 3 * 60_000;
/** Polling stops after this long; the report keeps being prepared and shows on the next visit. */
const GIVE_UP_AFTER_MS = 20 * 60_000;

/** The real steps of the report, with the one in progress marked. */
function stepsFor(stage: string | null): Step[] {
  const at = REPORT_STAGES.findIndex((s) => s.label === stage);
  const current = at === -1 ? 0 : at;
  return REPORT_STAGES.map((s, i) => ({
    key: s.key,
    label: s.label,
    status: i < current ? "done" : i === current ? "active" : "skipped",
  }));
}

/**
 * Waits for a creator report: asks for its status every few seconds, shows the step it is on, and
 * reloads the page's data once it has finished (or could not finish).
 */
export function ReportProgress({ reportId, handle, initial, intervalMs = 2500 }: { reportId: string; handle: string; initial: Status; intervalMs?: number }) {
  const router = useRouter();
  const [state, setState] = useState<Status>(initial);
  const [slow, setSlow] = useState(false);
  const [stopped, setStopped] = useState(false);
  const [trouble, setTrouble] = useState(false);
  const started = useRef<number | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    started.current = Date.now();

    async function poll() {
      try {
        const response = await fetch(`/api/app/creators/reports/${encodeURIComponent(reportId)}`, { signal: controller.signal, cache: "no-store" });
        if (response.status === 404) {
          setStopped(true);
          return;
        }
        if (!response.ok) throw new Error(String(response.status));
        const next = (await response.json()) as Status;
        setState({ status: next.status, stage: next.stage });
        setTrouble(false);
        if (TERMINAL.includes(next.status)) {
          router.refresh();
          return;
        }
      } catch {
        if (controller.signal.aborted) return;
        setTrouble(true);
      }
      const elapsed = Date.now() - (started.current ?? Date.now());
      if (elapsed > SLOW_AFTER_MS) setSlow(true);
      if (elapsed > GIVE_UP_AFTER_MS) {
        setStopped(true);
        return;
      }
      timer = setTimeout(poll, intervalMs);
    }

    timer = setTimeout(poll, intervalMs);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [reportId, intervalMs, router]);

  if (TERMINAL.includes(state.status)) {
    return (
      <p role="status" className="text-muted">
        {state.status === "complete" ? "Your report is ready. Loading it…" : "Loading what happened…"}
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-5">
      <ProgressSteps steps={stepsFor(state.stage)} />
      <p className="text-small text-muted">
        A report on @{handle} usually takes a minute or two. You can leave this page — the report keeps being prepared and will be here when you come back.
      </p>
      {trouble ? (
        <Notice tone="caution" title="We lost touch for a moment">
          We&apos;ll keep checking. If this stays, reload the page.
        </Notice>
      ) : null}
      {slow && !stopped ? (
        <Notice tone="neutral" title="This is taking longer than usual">
          Busy moments can slow reports down. It will finish on its own — there is nothing you need to do.
        </Notice>
      ) : null}
      {stopped ? (
        <Notice tone="neutral" title="Still being prepared">
          We stopped checking automatically. Reload the page in a little while to see the report.
        </Notice>
      ) : null}
    </div>
  );
}
