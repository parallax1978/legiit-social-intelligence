import type { ReactNode } from "react";
import { Notice } from "@/components/ui/Basics";
import type { FormState } from "@/lib/auth/form-state";

/**
 * The one-line answer of a form: what happened and, where there is one, the next step.
 * `nextSteps` adds a link for a failure code (for example "recovery_required" → ask for a new email).
 * Field errors are shown under their fields; this only shows the line for the whole form.
 */
export function FormMessage({ state, nextSteps = {} }: { state: FormState; nextSteps?: Partial<Record<string, ReactNode>> }) {
  if (state.status === "idle" || !state.message) return null;
  if (state.status === "success") {
    return (
      <Notice tone="positive" role="status">
        {state.message}
      </Notice>
    );
  }
  const next = state.code ? nextSteps[state.code] : undefined;
  return (
    <Notice tone="danger" role="alert">
      <p>{state.message}</p>
      {next ? <p className="mt-1.5">{next}</p> : null}
    </Notice>
  );
}

/** `aria-invalid` and `aria-describedby` for a control whose field may have an error. */
export function errorProps(state: FormState, name: string, id: string): { "aria-invalid"?: true; "aria-describedby"?: string } {
  return state.fieldErrors?.[name] ? { "aria-invalid": true, "aria-describedby": `${id}-error` } : {};
}
