"use client";

import { useActionState, type ReactNode } from "react";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { IDLE_RESULT, type ActionResult } from "@/lib/admin/types";
import { cn } from "@/lib/ui/cn";

export type ConsoleAction = (previous: ActionResult, formData: FormData) => Promise<ActionResult>;

/**
 * One console action as a small form: hidden values, optional extra fields, one button, and the
 * result in a line next to it. `confirm` asks before submitting (for actions that cost money or
 * stop work).
 */
export function ActionForm({
  action,
  hidden = {},
  label,
  variant = "secondary",
  size = "sm",
  confirm,
  children,
  className,
}: {
  action: ConsoleAction;
  hidden?: Record<string, string>;
  label: string;
  variant?: "primary" | "secondary" | "ghost" | "danger" | "quiet";
  size?: "sm" | "md";
  confirm?: string;
  children?: ReactNode;
  className?: string;
}) {
  const [state, formAction] = useActionState(action, IDLE_RESULT);
  return (
    <form
      action={formAction}
      onSubmit={(event) => {
        if (confirm && !window.confirm(confirm)) event.preventDefault();
      }}
      className={cn("flex flex-wrap items-center gap-x-3 gap-y-2", className)}
    >
      {Object.entries(hidden).map(([name, value]) => (
        <input key={name} type="hidden" name={name} value={value} />
      ))}
      {children}
      <SubmitButton variant={variant} size={size}>
        {label}
      </SubmitButton>
      {state.status !== "idle" && state.message ? (
        <p role={state.status === "error" ? "alert" : "status"} className={cn("text-small", state.status === "error" ? "text-danger" : "text-positive")}>
          {state.message}
        </p>
      ) : null}
    </form>
  );
}
