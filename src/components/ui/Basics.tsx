import type { ReactNode } from "react";
import { cn } from "@/lib/ui/cn";
import { initials } from "@/lib/format";

/** A content-shaped placeholder while data arrives. */
export function Skeleton({ className }: { className?: string }) {
  return <span aria-hidden="true" className={cn("skeleton block h-4", className)} />;
}

export function SkeletonText({ lines = 3, className }: { lines?: number; className?: string }) {
  return (
    <span aria-hidden="true" className={cn("flex flex-col gap-2.5", className)}>
      {Array.from({ length: lines }, (_, i) => (
        <Skeleton key={i} className={i === lines - 1 ? "w-3/5" : "w-full"} />
      ))}
    </span>
  );
}

export function Avatar({ name, size = "md", className }: { name: string | null | undefined; size?: "sm" | "md" | "lg"; className?: string }) {
  const dims = size === "lg" ? "size-12 text-[1rem]" : size === "sm" ? "size-7 text-[0.6875rem]" : "size-9 text-small";
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-full bg-accent-soft font-semibold text-accent ring-1 ring-inset ring-[color-mix(in_srgb,var(--accent)_18%,transparent)]",
        dims,
        className,
      )}
    >
      {initials(name)}
    </span>
  );
}

type Tone = "neutral" | "accent" | "positive" | "caution" | "danger";

const TAG_TONES: Record<Tone, string> = {
  neutral: "bg-[color-mix(in_srgb,var(--text)_6%,transparent)] text-muted",
  accent: "bg-accent-soft text-accent",
  positive: "bg-positive-soft text-positive",
  caution: "bg-caution-soft text-caution",
  danger: "bg-danger-soft text-danger",
};

/** A quiet inline label. Use sparingly; never for technical states. */
export function Tag({ tone = "neutral", className, children }: { tone?: Tone; className?: string; children: ReactNode }) {
  return (
    <span className={cn("inline-flex h-6 items-center rounded-sm px-2 text-[0.75rem] font-medium leading-none", TAG_TONES[tone], className)}>
      {children}
    </span>
  );
}

const NOTICE_TONES: Record<Tone, string> = {
  neutral: "border-line bg-sunken text-fg",
  accent: "border-[color-mix(in_srgb,var(--accent)_22%,transparent)] bg-accent-soft text-fg",
  positive: "border-[color-mix(in_srgb,var(--positive)_26%,transparent)] bg-positive-soft text-fg",
  caution: "border-[color-mix(in_srgb,var(--caution)_28%,transparent)] bg-caution-soft text-fg",
  danger: "border-[color-mix(in_srgb,var(--danger)_28%,transparent)] bg-danger-soft text-fg",
};

/** An inline message: what happened and what to do next. */
export function Notice({
  tone = "neutral",
  title,
  children,
  action,
  className,
  role,
}: {
  tone?: Tone;
  title?: string;
  children?: ReactNode;
  action?: ReactNode;
  className?: string;
  role?: "status" | "alert";
}) {
  return (
    <div
      role={role ?? (tone === "danger" ? "alert" : "status")}
      className={cn("flex flex-wrap items-start justify-between gap-x-6 gap-y-3 rounded-md border px-4 py-3", NOTICE_TONES[tone], className)}
    >
      <div className="min-w-0 flex-1">
        {title ? <p className="font-medium">{title}</p> : null}
        {children ? <div className={cn("text-[0.9375rem] text-muted", title && "mt-0.5")}>{children}</div> : null}
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  );
}

/** Says what will appear here and offers one way forward. */
export function EmptyState({
  title,
  children,
  action,
  className,
}: {
  title: string;
  children?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("rounded-lg border border-dashed border-line-strong px-6 py-12 text-center", className)}>
      <h3 className="text-item text-fg">{title}</h3>
      {children ? <p className="mx-auto mt-2 max-w-md text-muted">{children}</p> : null}
      {action ? <div className="mt-6 flex justify-center">{action}</div> : null}
    </div>
  );
}

export function ErrorState({
  title = "Something went wrong",
  children,
  action,
  className,
}: {
  title?: string;
  children?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div role="alert" className={cn("rounded-lg border border-line px-6 py-10 text-center", className)}>
      <h3 className="text-item text-fg">{title}</h3>
      {children ? <p className="mx-auto mt-2 max-w-md text-muted">{children}</p> : null}
      {action ? <div className="mt-6 flex justify-center">{action}</div> : null}
    </div>
  );
}

/** A section heading with an optional one-line description and a trailing action. */
export function SectionHeading({
  title,
  description,
  action,
  as: Tag = "h2",
  className,
}: {
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  as?: "h2" | "h3";
  className?: string;
}) {
  return (
    <div className={cn("flex flex-wrap items-end justify-between gap-x-6 gap-y-2", className)}>
      <div className="min-w-0">
        <Tag className={Tag === "h2" ? "text-section text-fg" : "text-item text-fg"}>{title}</Tag>
        {description ? <p className="mt-1 text-muted">{description}</p> : null}
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  );
}

/** One measured figure with its label. */
export function Stat({ label, value, hint, className }: { label: string; value: ReactNode; hint?: ReactNode; className?: string }) {
  return (
    <div className={cn("min-w-0", className)}>
      <dt className="text-small text-muted">{label}</dt>
      <dd className="nums mt-1 text-[1.375rem] font-semibold leading-7 tracking-[-0.02em] text-fg">{value}</dd>
      {hint ? <dd className="mt-0.5 text-small text-subtle">{hint}</dd> : null}
    </div>
  );
}

/** A small uppercase label above a group. Use sparingly. */
export function Eyebrow({ children, className }: { children: ReactNode; className?: string }) {
  return <p className={cn("text-label uppercase text-subtle", className)}>{children}</p>;
}

/** A hairline rule between stacked sections. */
export function Divider({ className }: { className?: string }) {
  return <hr className={cn("border-0 border-t border-line", className)} />;
}

/**
 * A trend line. Draws nothing unless there are at least three real points —
 * two points are a comparison, not a trend.
 */
export function Sparkline({ values, width = 96, height = 28, className, label }: { values: number[]; width?: number; height?: number; className?: string; label?: string }) {
  const points = values.filter((v) => Number.isFinite(v));
  if (points.length < 3) return null;
  const min = Math.min(...points);
  const max = Math.max(...points);
  const span = max - min || 1;
  const step = (width - 4) / (points.length - 1);
  const coords = points.map((v, i) => [2 + i * step, 2 + (height - 4) * (1 - (v - min) / span)] as const);
  const d = coords.map(([x, y], i) => `${i === 0 ? "M" : "L"}${x.toFixed(1)} ${y.toFixed(1)}`).join(" ");
  const [lx, ly] = coords[coords.length - 1];
  return (
    <svg viewBox={`0 0 ${width} ${height}`} width={width} height={height} role="img" aria-label={label ?? "Trend"} className={cn("text-accent", className)}>
      <path d={d} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx={lx} cy={ly} r="2.25" fill="currentColor" />
    </svg>
  );
}
