import type { ReactNode } from "react";
import { ErrorState, Skeleton, SkeletonText } from "@/components/ui/Basics";
import { ReloadButton } from "@/components/shell/ReloadButton";
import { cn } from "@/lib/ui/cn";

/** One block of a settings page: a heading, an optional sentence, the content. */
export function SettingsSection({
  id,
  title,
  description,
  action,
  children,
  className,
}: {
  /** Used for the heading's id, so the section is labelled by it. */
  id: string;
  title: string;
  description?: ReactNode;
  action?: ReactNode;
  children?: ReactNode;
  className?: string;
}) {
  const headingId = `${id}-heading`;
  return (
    <section id={id} aria-labelledby={headingId} className={cn("flex flex-col gap-5", className)}>
      <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-2">
        <div className="min-w-0">
          <h2 id={headingId} className="text-section text-fg">
            {title}
          </h2>
          {description ? <div className="mt-1 max-w-2xl text-muted">{description}</div> : null}
        </div>
        {action ? <div className="shrink-0">{action}</div> : null}
      </div>
      {children}
    </section>
  );
}

/** A form-shaped placeholder while a settings section loads. Deterministic. */
export function SettingsSkeleton({ fields = 3, className }: { fields?: number; className?: string }) {
  return (
    <div aria-busy="true" className={cn("flex flex-col gap-6", className)}>
      <span className="sr-only">Loading</span>
      <div>
        <Skeleton className="h-6 w-40" />
        <SkeletonText lines={1} className="mt-2 max-w-md" />
      </div>
      {Array.from({ length: fields }, (_, i) => (
        <div key={i} className="flex flex-col gap-2">
          <Skeleton className="h-4 w-32" />
          <Skeleton className={i === 1 ? "h-24 w-full" : "h-11 w-full"} />
        </div>
      ))}
      <Skeleton className="h-10 w-32" />
    </div>
  );
}

/** A section that could not be loaded: what happened and what to do. */
export function SettingsLoadProblem({ title = "This section didn't load", children }: { title?: string; children?: ReactNode }) {
  return (
    <ErrorState title={title} action={<ReloadButton />}>
      {children ?? "Something went wrong on our side. Nothing has changed. Please try again in a moment."}
    </ErrorState>
  );
}
