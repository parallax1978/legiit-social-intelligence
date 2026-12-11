import type { ComponentProps, ReactNode } from "react";
import { cn } from "@/lib/ui/cn";

const CONTROL =
  "block w-full rounded-md border border-line-strong bg-surface px-3.5 text-[0.9375rem] text-fg shadow-xs " +
  "placeholder:text-subtle transition-[border-color,box-shadow] duration-150 " +
  "hover:border-[color-mix(in_srgb,var(--text)_28%,transparent)] " +
  "focus:border-accent focus:shadow-[var(--focus-ring)] focus:outline-none " +
  "disabled:bg-sunken disabled:text-subtle " +
  "aria-[invalid=true]:border-danger aria-[invalid=true]:focus:shadow-[0_0_0_3px_color-mix(in_srgb,var(--danger)_24%,transparent)]";

export const controlClass = CONTROL;

/** Label, optional hint and error for one form control. Pass the control as children. */
export function Field({
  label,
  htmlFor,
  hint,
  error,
  optional,
  className,
  children,
}: {
  label: string;
  htmlFor: string;
  hint?: ReactNode;
  error?: string | null;
  optional?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={cn("flex flex-col gap-1.5", className)}>
      <label htmlFor={htmlFor} className="flex items-baseline justify-between text-small font-medium text-fg">
        <span>{label}</span>
        {optional ? <span className="font-normal text-subtle">Optional</span> : null}
      </label>
      {children}
      {error ? (
        <p id={`${htmlFor}-error`} role="alert" className="text-small text-danger">
          {error}
        </p>
      ) : hint ? (
        <p id={`${htmlFor}-hint`} className="text-small text-subtle">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

export function Input({ className, ...rest }: ComponentProps<"input">) {
  return <input className={cn(CONTROL, "h-11", className)} {...rest} />;
}

export function Textarea({ className, rows = 3, ...rest }: ComponentProps<"textarea">) {
  return <textarea rows={rows} className={cn(CONTROL, "min-h-[5.5rem] resize-y py-2.5 leading-6", className)} {...rest} />;
}

export function Select({ className, children, ...rest }: ComponentProps<"select">) {
  return (
    <select
      className={cn(
        CONTROL,
        "h-11 appearance-none bg-[length:1rem] bg-[right_0.75rem_center] bg-no-repeat pr-10",
        "bg-[url('data:image/svg+xml;utf8,%3Csvg%20xmlns%3D%22http%3A//www.w3.org/2000/svg%22%20viewBox%3D%220%200%2016%2016%22%20fill%3D%22none%22%20stroke%3D%22%23667085%22%20stroke-width%3D%221.6%22%20stroke-linecap%3D%22round%22%20stroke-linejoin%3D%22round%22%3E%3Cpath%20d%3D%22m4%206%204%204%204-4%22/%3E%3C/svg%3E')]",
        className,
      )}
      {...rest}
    >
      {children}
    </select>
  );
}

export function Checkbox({ label, hint, className, id, ...rest }: { label: ReactNode; hint?: ReactNode } & ComponentProps<"input">) {
  return (
    <label htmlFor={id} className={cn("flex cursor-pointer items-start gap-3", className)}>
      <input
        id={id}
        type="checkbox"
        className="mt-0.5 size-[1.125rem] shrink-0 cursor-pointer rounded-xs border border-line-strong accent-[var(--accent)]"
        {...rest}
      />
      <span className="flex flex-col">
        <span className="text-[0.9375rem] text-fg">{label}</span>
        {hint ? <span className="text-small text-subtle">{hint}</span> : null}
      </span>
    </label>
  );
}

/** An on/off setting. Renders a real checkbox so it works in plain forms. */
export function Switch({
  label,
  hint,
  className,
  id,
  ...rest
}: { label: ReactNode; hint?: ReactNode } & Omit<ComponentProps<"input">, "type">) {
  return (
    <label htmlFor={id} className={cn("flex cursor-pointer items-start justify-between gap-6", className)}>
      <span className="flex flex-col">
        <span className="text-[0.9375rem] font-medium text-fg">{label}</span>
        {hint ? <span className="mt-0.5 text-small text-muted">{hint}</span> : null}
      </span>
      <span className="relative mt-0.5 inline-flex shrink-0">
        <input id={id} type="checkbox" role="switch" className="peer sr-only" {...rest} />
        <span
          aria-hidden="true"
          className="h-6 w-10 rounded-full bg-[color-mix(in_srgb,var(--text)_18%,transparent)] transition-colors duration-150 peer-checked:bg-accent peer-focus-visible:shadow-[var(--focus-ring)] peer-disabled:opacity-50"
        />
        <span
          aria-hidden="true"
          className="pointer-events-none absolute left-0.5 top-0.5 size-5 rounded-full bg-white shadow-sm transition-transform duration-150 peer-checked:translate-x-4"
        />
      </span>
    </label>
  );
}
