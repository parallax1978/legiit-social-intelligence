"use client";

import { useActionState, useRef } from "react";
import { IDLE_FORM } from "@/components/today/action-types";
import { controlClass } from "@/components/ui/Field";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { cn } from "@/lib/ui/cn";
import { submitInterestsAction } from "./actions";

const EXAMPLES = [
  "I post short home-workout videos for busy parents.",
  "I run a small agency and write about SEO for local businesses.",
  "I share personal finance tips for people in their twenties.",
  "I'm a SaaS founder posting what I learn about B2B marketing.",
];

const MAX_CHARS = 1500;

/** "What do you create, and for whom?" — free text, with examples that fill the box. */
export function WelcomeForm({ initial }: { initial: string }) {
  const [state, formAction] = useActionState(submitInterestsAction, { ...IDLE_FORM, value: initial });
  const box = useRef<HTMLTextAreaElement>(null);
  const error = state.status === "error" ? state.message : null;

  const fillExample = (text: string) => {
    if (!box.current) return;
    box.current.value = text;
    box.current.focus();
  };

  return (
    <form action={formAction} className="flex flex-col gap-4">
      <label htmlFor="interests" className="sr-only">
        What do you create, and for whom?
      </label>
      <textarea
        key={`${state.status}:${state.value}`}
        ref={box}
        id="interests"
        name="interests"
        rows={4}
        required
        minLength={3}
        maxLength={MAX_CHARS}
        defaultValue={state.value}
        placeholder="For example: I write about email marketing for small online shops."
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? "interests-error" : "interests-hint"}
        className={cn(controlClass, "resize-y py-3 text-[1rem] leading-7")}
      />
      {error ? (
        <p id="interests-error" role="alert" className="text-small text-danger">
          {error}
        </p>
      ) : (
        <p id="interests-hint" className="text-small text-subtle">
          A sentence or two is plenty. We use it only to choose your topics and tailor your briefing; nobody else sees it.
        </p>
      )}

      <div>
        <p className="text-small font-medium text-muted">Need a starting point?</p>
        <ul className="mt-2 flex flex-wrap gap-2" aria-label="Examples">
          {EXAMPLES.map((example) => (
            <li key={example}>
              <button
                type="button"
                onClick={() => fillExample(example)}
                className="rounded-full border border-line bg-surface px-3 py-1.5 text-left text-small text-muted transition-colors duration-150 hover:border-accent hover:text-fg"
              >
                {example}
              </button>
            </li>
          ))}
        </ul>
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-3">
        <SubmitButton variant="primary" size="lg">
          Build my dashboard
        </SubmitButton>
      </div>
    </form>
  );
}
