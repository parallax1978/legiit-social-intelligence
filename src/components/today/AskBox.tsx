"use client";

import { useActionState } from "react";
import { askAction } from "@/app/(app)/today/actions";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { controlClass } from "@/components/ui/Field";
import { cn } from "@/lib/ui/cn";
import { IDLE_FORM } from "./action-types";

const PLACEHOLDER = "For example: which openings are working for fitness coaches this month?";

/**
 * The compact "Ask anything" box: starts research exactly like the Research workspace and opens
 * it there. Refusals (allowance used up, email not confirmed …) are shown here, with the question
 * kept in the box.
 */
export function AskBox({ className }: { className?: string }) {
  const [state, formAction] = useActionState(askAction, IDLE_FORM);
  const error = state.status === "error" ? state.message : null;
  return (
    <section id="ask-anything" aria-labelledby="ask-heading" className={cn("scroll-mt-24 rounded-lg border border-line bg-surface p-5", className)}>
      <h2 id="ask-heading" className="text-item text-fg">
        Ask anything
      </h2>
      <p className="mt-1 text-small text-muted">We search public posts on X, measure what we find and show you the evidence.</p>
      <form action={formAction} className="mt-4 flex flex-col gap-3">
        <label htmlFor="ask-question" className="sr-only">
          Your question
        </label>
        <textarea
          key={`${state.status}:${state.value}`}
          id="ask-question"
          name="question"
          rows={3}
          required
          minLength={3}
          maxLength={2000}
          defaultValue={state.value}
          placeholder={PLACEHOLDER}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? "ask-question-error" : undefined}
          className={cn(controlClass, "resize-y py-2.5 leading-6")}
        />
        {error ? (
          <p id="ask-question-error" role="alert" className="text-small text-danger">
            {error}
          </p>
        ) : null}
        <SubmitButton variant="secondary" size="sm" className="self-start">
          Start research
        </SubmitButton>
      </form>
    </section>
  );
}
