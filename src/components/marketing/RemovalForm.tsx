"use client";

import { useActionState, useState } from "react";
import { requestRemovalAction } from "@/app/(marketing)/removal/actions";
import { FormMessage, errorProps } from "@/components/auth/FormMessage";
import { Notice } from "@/components/ui/Basics";
import { Button } from "@/components/ui/Button";
import { Field, Input, Textarea } from "@/components/ui/Field";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { IDLE_FORM_STATE, type FormState } from "@/lib/auth/form-state";
import { cn } from "@/lib/ui/cn";

type Kind = "post" | "creator";

/** Limits shown in the form; the removals layer enforces the same ones (REMOVAL_LIMITS). */
const REFERENCE_MAX = 500;
const EMAIL_MAX = 254;
const REASON_MAX = 1000;

const COPY: Record<Kind, { label: string; hint: string; placeholder: string; inputMode: "url" | "text" }> = {
  post: {
    label: "Link to the post on X",
    hint: "Open the post on X and copy the address from your browser. A post number on its own also works.",
    placeholder: "https://x.com/name/status/1234567890",
    inputMode: "url",
  },
  creator: {
    label: "The account's handle",
    hint: "For example @name, or a link to the profile on X.",
    placeholder: "@name",
    inputMode: "text",
  },
};

/**
 * The public removal request form. After a request is sent it says so and offers to send another;
 * "another" starts a fresh form rather than resubmitting the last one.
 */
export function RemovalForm() {
  const [round, setRound] = useState(0);
  return <RemovalFormRound key={round} onAnother={() => setRound((n) => n + 1)} />;
}

function RemovalFormRound({ onAnother }: { onAnother: () => void }) {
  const [state, formAction] = useActionState(requestRemovalAction, IDLE_FORM_STATE);
  if (state.status === "success") {
    return (
      <div className="flex flex-col gap-5">
        <Notice tone="positive" role="status" title="Request received">
          {state.message}
        </Notice>
        <div>
          <Button variant="secondary" onClick={onAnother}>
            Send another request
          </Button>
        </div>
      </div>
    );
  }
  return <RemovalFields state={state} formAction={formAction} />;
}

function RemovalFields({ state, formAction }: { state: FormState; formAction: (payload: FormData) => void }) {
  const initial: Kind = state.values?.kind === "creator" ? "creator" : "post";
  const [kind, setKind] = useState<Kind>(initial);
  const copy = COPY[kind];
  const kindError = state.fieldErrors?.kind;
  return (
    <form action={formAction} noValidate className="flex flex-col gap-6">
      <FormMessage state={state} />

      <fieldset aria-describedby={kindError ? "removal-kind-error" : undefined}>
        <legend className="text-small font-medium text-fg">What should we remove?</legend>
        <div className="mt-2 grid gap-2 sm:grid-cols-2">
          {(["post", "creator"] as const).map((value) => (
            <label
              key={value}
              className={cn(
                "flex min-h-12 cursor-pointer items-start gap-3 rounded-md border px-3.5 py-3 transition-colors",
                kind === value ? "border-accent bg-accent-soft" : "border-line-strong bg-surface hover:bg-sunken",
                "has-[:focus-visible]:shadow-[var(--focus-ring)]",
              )}
            >
              <input
                type="radio"
                name="kind"
                value={value}
                defaultChecked={kind === value}
                onChange={() => setKind(value)}
                className="mt-0.5 size-4 shrink-0 accent-[var(--accent)]"
              />
              <span className="min-w-0">
                <span className="block text-[0.9375rem] font-medium text-fg">{value === "post" ? "A post" : "An account"}</span>
                <span className="block text-small text-muted">
                  {value === "post" ? "One post on X and anything we show from it." : "An X account and everything we show from it."}
                </span>
              </span>
            </label>
          ))}
        </div>
        {kindError ? (
          <p id="removal-kind-error" role="alert" className="mt-1.5 text-small text-danger">
            {kindError}
          </p>
        ) : null}
      </fieldset>

      <Field label={copy.label} htmlFor="removal-reference" hint={copy.hint} error={state.fieldErrors?.reference}>
        <Input
          id="removal-reference"
          name="reference"
          type="text"
          inputMode={copy.inputMode}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          required
          maxLength={REFERENCE_MAX}
          placeholder={copy.placeholder}
          defaultValue={state.values?.reference ?? ""}
          aria-describedby={state.fieldErrors?.reference ? undefined : "removal-reference-hint"}
          {...errorProps(state, "reference", "removal-reference")}
        />
      </Field>

      <Field
        label="Your email address"
        htmlFor="removal-email"
        optional
        hint="Only so we can contact you about this request if we need to. We do not add it to any list."
        error={state.fieldErrors?.email}
      >
        <Input
          id="removal-email"
          name="email"
          type="email"
          inputMode="email"
          autoComplete="email"
          maxLength={EMAIL_MAX}
          defaultValue={state.values?.email ?? ""}
          aria-describedby={state.fieldErrors?.email ? undefined : "removal-email-hint"}
          {...errorProps(state, "email", "removal-email")}
        />
      </Field>

      <Field
        label="Anything we should know"
        htmlFor="removal-reason"
        optional
        hint="For example, that you are the author or act for them. Up to 1,000 characters."
        error={state.fieldErrors?.reason}
      >
        <Textarea
          id="removal-reason"
          name="reason"
          rows={4}
          maxLength={REASON_MAX}
          defaultValue={state.values?.reason ?? ""}
          aria-describedby={state.fieldErrors?.reason ? undefined : "removal-reason-hint"}
          {...errorProps(state, "reason", "removal-reason")}
        />
      </Field>

      <div>
        <SubmitButton variant="primary" size="lg">
          Send request
        </SubmitButton>
      </div>
    </form>
  );
}
