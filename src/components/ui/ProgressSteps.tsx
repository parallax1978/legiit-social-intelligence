import { cn } from "@/lib/ui/cn";

export type Step = { key: string; label: string; status: "active" | "done" | "skipped" | "failed"; detail?: string | null };

/**
 * The real steps of a piece of work, in the order they happen. Not a decorative progress bar:
 * each line is something that was actually done, with what it found.
 */
export function ProgressSteps({ steps, className }: { steps: Step[]; className?: string }) {
  return (
    <ol className={cn("flex flex-col", className)} aria-live="polite">
      {steps.map((step, i) => {
        const last = i === steps.length - 1;
        return (
          <li key={step.key} className="relative flex gap-3.5 pb-5 last:pb-0">
            {!last ? <span aria-hidden="true" className="absolute left-[0.5625rem] top-6 h-[calc(100%-1.5rem)] w-px bg-line" /> : null}
            <StepMark status={step.status} />
            <div className="min-w-0 pt-px">
              <p className={cn("text-[0.9375rem] leading-5", step.status === "active" ? "font-medium text-fg" : step.status === "skipped" ? "text-subtle" : "text-fg")}>
                {step.label}
                {step.status === "active" ? <span className="sr-only"> — in progress</span> : null}
              </p>
              {step.detail ? <p className="mt-1 text-small text-muted">{step.detail}</p> : null}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

function StepMark({ status }: { status: Step["status"] }) {
  if (status === "active") {
    return (
      <span aria-hidden="true" className="relative mt-0.5 flex size-[1.125rem] shrink-0 items-center justify-center">
        <span className="absolute inset-0 rounded-full bg-accent opacity-20" />
        <span className="size-2 animate-pulse-dot rounded-full bg-accent" />
      </span>
    );
  }
  if (status === "done") {
    return (
      <span aria-hidden="true" className="mt-0.5 flex size-[1.125rem] shrink-0 items-center justify-center rounded-full bg-accent text-white">
        <svg viewBox="0 0 12 12" className="size-2.5">
          <path d="M2.5 6.2l2.3 2.3 4.7-5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </span>
    );
  }
  if (status === "failed") {
    return (
      <span aria-hidden="true" className="mt-0.5 flex size-[1.125rem] shrink-0 items-center justify-center rounded-full bg-danger-soft text-danger">
        <svg viewBox="0 0 12 12" className="size-2.5">
          <path d="M3.2 3.2l5.6 5.6m0-5.6L3.2 8.8" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
      </span>
    );
  }
  return <span aria-hidden="true" className="mt-0.5 size-[1.125rem] shrink-0 rounded-full border border-dashed border-line-strong" />;
}
