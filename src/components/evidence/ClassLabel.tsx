import { CLASSIFICATION_HELP, CLASSIFICATION_LABEL, type Classification } from "@/lib/intel/types";
import { cn } from "@/lib/ui/cn";

/**
 * The performance class of a post, as quiet text with a small mark.
 * Each class looks different on purpose: they are never interchangeable.
 */
export function ClassLabel({ classification, className, withHelp = false }: { classification: Classification; className?: string; withHelp?: boolean }) {
  const label = CLASSIFICATION_LABEL[classification];
  return (
    <span className={cn("inline-flex items-center gap-1.5 text-small font-semibold", TEXT[classification], className)} title={withHelp ? undefined : CLASSIFICATION_HELP[classification]}>
      <ClassMark classification={classification} />
      <span className={classification === "verified_outlier" ? "text-brand-gradient" : undefined}>{label}</span>
    </span>
  );
}

const TEXT: Record<Classification, string> = {
  verified_outlier: "text-accent",
  high_performer: "text-fg",
  emerging: "text-caution",
  discussion: "text-muted",
  unqualified: "text-subtle",
};

export function ClassMark({ classification, className }: { classification: Classification; className?: string }) {
  const base = cn("size-3.5 shrink-0", className);
  switch (classification) {
    case "verified_outlier":
      // A four-point spark in the brand gradient: far above this creator's usual.
      return (
        <svg viewBox="0 0 14 14" className={base} aria-hidden="true">
          <defs>
            <linearGradient id="class-breakout" x1="0" y1="0" x2="1" y2="0">
              <stop offset="0" stopColor="#8A12DC" />
              <stop offset="1" stopColor="#EB47AC" />
            </linearGradient>
          </defs>
          <path d="M7 0.5c.5 3.4 2.6 5.5 6 6-3.4.5-5.5 2.6-6 6-.5-3.4-2.6-5.5-6-6 3.4-.5 5.5-2.6 6-6Z" fill="url(#class-breakout)" />
        </svg>
      );
    case "high_performer":
      // Rising bars: strong reach in absolute terms.
      return (
        <svg viewBox="0 0 14 14" className={base} aria-hidden="true">
          <rect x="1.5" y="8" width="2.6" height="4.5" rx="0.8" fill="currentColor" opacity="0.45" />
          <rect x="5.7" y="5" width="2.6" height="7.5" rx="0.8" fill="currentColor" opacity="0.7" />
          <rect x="9.9" y="1.5" width="2.6" height="11" rx="0.8" fill="currentColor" />
        </svg>
      );
    case "emerging":
      // A dot with a ring: an early signal, not proof.
      return (
        <svg viewBox="0 0 14 14" className={base} aria-hidden="true">
          <circle cx="7" cy="7" r="5.4" fill="none" stroke="currentColor" strokeWidth="1.3" opacity="0.45" />
          <circle cx="7" cy="7" r="2.4" fill="currentColor" />
        </svg>
      );
    case "discussion":
      return (
        <svg viewBox="0 0 14 14" className={base} aria-hidden="true">
          <path d="M2 3.4c0-.8.6-1.4 1.4-1.4h7.2c.8 0 1.4.6 1.4 1.4v4.9c0 .8-.6 1.4-1.4 1.4H7.2L4.3 12v-2.3h-.9c-.8 0-1.4-.6-1.4-1.4V3.4Z" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
        </svg>
      );
    default:
      return (
        <svg viewBox="0 0 14 14" className={base} aria-hidden="true">
          <path d="M3 7h8" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
        </svg>
      );
  }
}
