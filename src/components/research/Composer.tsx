"use client";

import { useActionState, useId, useState } from "react";
import { investigatePostAction, startResearchAction } from "@/app/(app)/research/actions";
import { PLATFORMS, PlatformStatus } from "@/components/marketing/platforms";
import { Field, Input, Textarea } from "@/components/ui/Field";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { DEPTH_HELP, DEPTH_LABEL, type ResearchDepth } from "@/lib/research/views";
import { cn } from "@/lib/ui/cn";
import { IDLE_FORM } from "./types";
import { DEPTHS, DEPTH_TIME, EXAMPLE_QUESTIONS } from "./wording";

/**
 * The research composer: the question, how deep to go, and where to look (X today; the other
 * platforms are shown as in development and cannot be chosen).
 */

export type ComposerLimits = {
  /** No research left today: the form explains instead of submitting. */
  researchExhausted: boolean;
  deepExhausted: boolean;
  /** The sentence to show when research is used up, with when it comes back. */
  exhaustedMessage: string | null;
  /** Email not confirmed yet: research cannot start. */
  unverified: boolean;
};

function DepthChoice({ name, value, onChange, deepExhausted, disabled }: { name: string; value: ResearchDepth; onChange: (d: ResearchDepth) => void; deepExhausted: boolean; disabled: boolean }) {
  const base = useId();
  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="mb-1.5 text-small font-medium text-fg">How deep should we go?</legend>
      <div className="grid gap-2 sm:grid-cols-3">
        {DEPTHS.map((depth) => {
          const id = `${base}-${depth}`;
          const off = disabled || (depth === "deep" && deepExhausted);
          return (
            <label
              key={depth}
              htmlFor={id}
              className={cn(
                "relative flex cursor-pointer flex-col gap-1 rounded-md border bg-surface px-3.5 py-3 transition-colors",
                value === depth ? "border-accent shadow-[var(--focus-ring)]" : "border-line-strong hover:border-[color-mix(in_srgb,var(--text)_28%,transparent)]",
                off && "cursor-not-allowed opacity-60",
              )}
            >
              <span className="flex items-center gap-2">
                <input
                  id={id}
                  type="radio"
                  name={name}
                  value={depth}
                  checked={value === depth}
                  onChange={() => onChange(depth)}
                  disabled={off}
                  className="size-4 accent-[var(--accent)]"
                  aria-describedby={`${id}-help`}
                />
                <span className="text-[0.9375rem] font-medium text-fg">{DEPTH_LABEL[depth]}</span>
              </span>
              <span id={`${id}-help`} className="text-small text-muted">
                {DEPTH_TIME[depth]}. {DEPTH_HELP[depth]}
                {depth === "deep" && deepExhausted ? " You have used today's deep dives." : ""}
              </span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

function PlatformChoice() {
  const base = useId();
  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="mb-1.5 text-small font-medium text-fg">Where to look</legend>
      <div className="flex flex-wrap gap-2">
        {PLATFORMS.map((p) => {
          const id = `${base}-${p.key}`;
          return (
            <label
              key={p.key}
              htmlFor={id}
              title={p.note}
              className={cn(
                "inline-flex items-center gap-2 rounded-md border px-3 py-2 text-[0.9375rem]",
                p.live ? "cursor-pointer border-accent bg-surface text-fg" : "cursor-not-allowed border-line bg-sunken text-muted",
              )}
            >
              <input id={id} type="radio" name="platform" value={p.key} defaultChecked={p.live} disabled={!p.live} className="size-4 accent-[var(--accent)]" />
              <span className="font-medium">{p.name}</span>
              <PlatformStatus live={p.live} />
            </label>
          );
        })}
      </div>
      <p className="text-small text-muted">We research public posts on X today. Instagram, TikTok, YouTube and Facebook are in development.</p>
    </fieldset>
  );
}

export function ResearchComposer({ limits, initialQuestion = "" }: { limits: ComposerLimits; initialQuestion?: string }) {
  const [state, action] = useActionState(startResearchAction, { ...IDLE_FORM, value: initialQuestion });
  const [question, setQuestion] = useState(initialQuestion);
  const [depth, setDepth] = useState<ResearchDepth>("standard");
  const fieldId = useId();
  const blocked = limits.researchExhausted || limits.unverified;
  const chosen = depth === "deep" && limits.deepExhausted ? "standard" : depth;

  return (
    <form action={action} className="flex flex-col gap-6" aria-describedby={state.status === "error" ? `${fieldId}-error` : undefined}>
      <Field label="What do you want to find out?" htmlFor={fieldId} error={state.status === "error" ? state.message : null}>
        <Textarea
          id={fieldId}
          name="question"
          rows={4}
          maxLength={2000}
          required
          minLength={3}
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          placeholder="Ask about a subject, an audience, a format or a trend on X."
          aria-invalid={state.status === "error" ? true : undefined}
          className="text-[1rem]"
        />
      </Field>

      <div>
        <p className="text-small font-medium text-fg">Try one of these</p>
        <div className="mt-2 flex flex-wrap gap-2">
          {EXAMPLE_QUESTIONS.map((q) => (
            <button
              key={q}
              type="button"
              onClick={() => setQuestion(q)}
              className="max-w-full rounded-full border border-line bg-surface px-3 py-1.5 text-left text-small text-fg hover:border-line-strong hover:bg-sunken"
            >
              {q}
            </button>
          ))}
        </div>
      </div>

      <DepthChoice name="depth" value={chosen} onChange={setDepth} deepExhausted={limits.deepExhausted} disabled={blocked} />
      <PlatformChoice />

      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-5">
        <p className="max-w-md text-small text-muted">
          {limits.unverified
            ? "Confirm your email address to start research."
            : limits.researchExhausted
              ? limits.exhaustedMessage
              : "You can leave the page while we work. We'll email you when the report is ready if you've asked us to."}
        </p>
        <SubmitButton variant="primary" size="lg" disabled={blocked || question.trim().length < 3}>
          Start research
        </SubmitButton>
      </div>
    </form>
  );
}

export function InvestigatePostForm({ limits, initialUrl = "" }: { limits: ComposerLimits; initialUrl?: string }) {
  const [state, action] = useActionState(investigatePostAction, { ...IDLE_FORM, extra: initialUrl });
  const base = useId();
  const blocked = limits.researchExhausted || limits.unverified;
  const error = state.status === "error" ? state.message : null;
  return (
    <form action={action} className="flex flex-col gap-4" key={`${state.status}-${state.message}`}>
      <Field label="Link to a post on X" htmlFor={`${base}-url`} error={error} hint="For example: https://x.com/handle/status/1234567890">
        <Input
          id={`${base}-url`}
          name="postUrl"
          type="url"
          inputMode="url"
          required
          defaultValue={state.extra ?? initialUrl}
          placeholder="https://x.com/…/status/…"
          aria-invalid={error ? true : undefined}
          disabled={blocked}
        />
      </Field>
      <Field label="What do you want to know about it?" htmlFor={`${base}-question`} optional hint="Leave empty and we'll look at why it performed the way it did and what you can learn from it.">
        <Textarea id={`${base}-question`} name="question" rows={2} maxLength={1900} defaultValue={state.value} disabled={blocked} />
      </Field>
      <input type="hidden" name="depth" value="standard" />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-small text-muted">A standard investigation. It counts toward today&apos;s research allowance.</p>
        <SubmitButton variant="secondary" disabled={blocked}>
          Investigate post
        </SubmitButton>
      </div>
    </form>
  );
}
