"use client";

import { useActionState, useId } from "react";
import { FormMessage } from "@/components/auth/FormMessage";
import { Field, Input } from "@/components/ui/Field";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { IDLE_FORM_STATE } from "@/lib/auth/form-state";
import { saveByLinkAction } from "./actions";

/**
 * Save any post on X by pasting its link, with an optional note and tags. The form empties after a
 * save (React resets a form once its action has finished) and keeps what was typed after an error.
 */
export function SaveByLinkForm({ noteMax, tagMax, maxTags }: { noteMax: number; tagMax: number; maxTags: number }) {
  const [state, formAction] = useActionState(saveByLinkAction, IDLE_FORM_STATE);
  const id = useId();

  const urlError = state.fieldErrors?.url;
  const values = state.status === "error" ? state.values : undefined;
  return (
    <form action={formAction} className="flex flex-col gap-4" noValidate>
      <FormMessage state={state} />
      <Field label="Link to a post on X" htmlFor={`${id}-url`} hint="For example https://x.com/name/status/1234567890123456789" error={urlError}>
        <Input
          id={`${id}-url`}
          name="url"
          type="url"
          inputMode="url"
          required
          autoComplete="off"
          spellCheck={false}
          maxLength={500}
          placeholder="https://x.com/…/status/…"
          defaultValue={values?.url ?? ""}
          aria-invalid={urlError ? true : undefined}
          aria-describedby={urlError ? `${id}-url-error` : `${id}-url-hint`}
        />
      </Field>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Field label="Note" htmlFor={`${id}-note`} optional hint={`Up to ${noteMax} characters. Only you can see it.`}>
          <Input id={`${id}-note`} name="note" maxLength={noteMax} autoComplete="off" defaultValue={values?.note ?? ""} aria-describedby={`${id}-note-hint`} />
        </Field>
        <Field label="Tags" htmlFor={`${id}-tags`} optional hint={`Separate with commas. Up to ${maxTags} tags of ${tagMax} characters.`}>
          <Input id={`${id}-tags`} name="tags" autoComplete="off" placeholder="hooks, launch" defaultValue={values?.tags ?? ""} aria-describedby={`${id}-tags-hint`} />
        </Field>
      </div>
      <div>
        <SubmitButton variant="primary">Save post</SubmitButton>
      </div>
    </form>
  );
}
