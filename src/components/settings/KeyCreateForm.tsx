"use client";

import { useActionState, useState } from "react";
import { createApiKeyAction } from "@/app/(app)/settings/actions";
import { Notice } from "@/components/ui/Basics";
import { Checkbox, Field, Input } from "@/components/ui/Field";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { KEY_NAME_MAX, KEY_SCOPES, SCOPE_COPY } from "./copy";
import { KeyReveal } from "./KeyReveal";
import { IDLE_CREATE_KEY } from "./types";

/**
 * Create a key with a name and the permissions it needs. The new key appears once, under the
 * form; the list of keys refreshes on its own.
 */
export function KeyCreateForm({ disabled = false }: { disabled?: boolean }) {
  const [state, formAction] = useActionState(createApiKeyAction, IDLE_CREATE_KEY);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const error = state.status === "error" ? state : null;
  const values = error?.values;
  const nameError = error?.fieldErrors?.name;
  const scopesError = error?.fieldErrors?.scopes;

  return (
    <div className="flex flex-col gap-5">
      <form action={formAction} noValidate className="flex flex-col gap-5">
        {error && !nameError && !scopesError ? (
          <Notice tone="danger" role="alert">
            {error.message}
          </Notice>
        ) : null}
        <Field label="Name" htmlFor="key-name" hint="So you can recognise it later, for example “Weekly report script”." error={nameError}>
          <Input
            id="key-name"
            name="name"
            maxLength={KEY_NAME_MAX}
            autoComplete="off"
            required
            disabled={disabled}
            defaultValue={values?.name ?? ""}
            aria-invalid={nameError ? true : undefined}
            aria-describedby={nameError ? "key-name-error" : "key-name-hint"}
          />
        </Field>
        <fieldset className="flex flex-col gap-3" aria-describedby={scopesError ? "key-scopes-error" : undefined} disabled={disabled}>
          <legend className="mb-3 text-small font-medium text-fg">What it may do</legend>
          {KEY_SCOPES.map((scope) => (
            <Checkbox
              key={scope}
              id={`key-scope-${scope}`}
              name="scopes"
              value={scope}
              defaultChecked={values ? values.scopes.includes(scope) : scope === "read"}
              label={SCOPE_COPY[scope].label}
              hint={SCOPE_COPY[scope].description}
            />
          ))}
          {scopesError ? (
            <p id="key-scopes-error" role="alert" className="text-small text-danger">
              {scopesError}
            </p>
          ) : null}
        </fieldset>
        <div>
          <SubmitButton variant="secondary" disabled={disabled}>
            Create key
          </SubmitButton>
        </div>
      </form>
      {state.status === "created" && state.key !== dismissed ? (
        <KeyReveal keyValue={state.key} name={state.name} scopes={state.scopes} onDone={() => setDismissed(state.key)} />
      ) : null}
    </div>
  );
}
