import Link from "next/link";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "@/lib/ui/cn";

type Variant = "primary" | "secondary" | "ghost" | "danger" | "quiet";
type Size = "sm" | "md" | "lg";

const BASE =
  "relative inline-flex shrink-0 select-none items-center justify-center gap-2 whitespace-nowrap rounded-md font-medium " +
  "transition-[background-color,border-color,color,box-shadow,opacity] duration-150 ease-out-soft " +
  "disabled:opacity-55 aria-disabled:opacity-55 aria-disabled:pointer-events-none";

const VARIANTS: Record<Variant, string> = {
  // The single most important action on a screen.
  primary:
    "bg-brand-gradient text-white shadow-xs hover:brightness-[1.06] active:brightness-95 " +
    "[text-shadow:0_1px_0_rgb(0_0_0/0.08)]",
  secondary: "border border-line-strong bg-surface text-fg shadow-xs hover:bg-sunken active:bg-sunken",
  ghost: "text-fg hover:bg-[color-mix(in_srgb,var(--text)_6%,transparent)]",
  quiet: "text-muted hover:text-fg hover:bg-[color-mix(in_srgb,var(--text)_6%,transparent)]",
  danger: "border border-[color-mix(in_srgb,var(--danger)_40%,transparent)] bg-surface text-danger hover:bg-danger-soft",
};

const SIZES: Record<Size, string> = {
  sm: "h-8 px-3 text-small",
  md: "h-10 px-4 text-[0.9375rem]",
  lg: "h-12 px-6 text-[1rem]",
};

export function buttonClass(variant: Variant = "secondary", size: Size = "md", className?: string): string {
  return cn(BASE, VARIANTS[variant], SIZES[size], className);
}

type CommonProps = { variant?: Variant; size?: Size; pending?: boolean; iconLeft?: ReactNode; iconRight?: ReactNode };

export function Button({
  variant = "secondary",
  size = "md",
  pending = false,
  iconLeft,
  iconRight,
  className,
  children,
  disabled,
  type = "button",
  ...rest
}: CommonProps & ComponentProps<"button">) {
  return (
    <button
      type={type}
      className={buttonClass(variant, size, className)}
      disabled={disabled || pending}
      aria-busy={pending || undefined}
      {...rest}
    >
      {pending ? <Spinner /> : iconLeft}
      <span className="truncate">{children}</span>
      {iconRight}
    </button>
  );
}

export function ButtonLink({
  variant = "secondary",
  size = "md",
  iconLeft,
  iconRight,
  className,
  children,
  ...rest
}: Omit<CommonProps, "pending"> & ComponentProps<typeof Link>) {
  return (
    <Link className={buttonClass(variant, size, className)} {...rest}>
      {iconLeft}
      <span className="truncate">{children}</span>
      {iconRight}
    </Link>
  );
}

export function Spinner({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" className={cn("size-4 animate-spin", className)}>
      <circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" strokeOpacity="0.28" strokeWidth="1.75" />
      <path d="M14.25 8a6.25 6.25 0 0 0-6.25-6.25" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
    </svg>
  );
}
