"use client";

import { Trash2, X } from "lucide-react";
import { useActionState, useId, useState } from "react";
import { FormMessage } from "@/components/auth/FormMessage";
import { Button } from "@/components/ui/Button";
import { Field, Input, Select } from "@/components/ui/Field";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { IDLE_FORM_STATE } from "@/lib/auth/form-state";
import {
  addCreatorAction,
  addTopicAction,
  createWatchlistAction,
  deleteWatchlistAction,
  removeWatchItemAction,
  renameWatchlistAction,
} from "./actions";

/* ------------------------------------------------------------------------------------------------
 * Lists
 * ---------------------------------------------------------------------------------------------- */

export function CreateWatchlistForm({ nameMax, defaultName = "" }: { nameMax: number; defaultName?: string }) {
  const [state, formAction] = useActionState(createWatchlistAction, IDLE_FORM_STATE);
  const id = useId();
  const error = state.fieldErrors?.name;
  return (
    <form action={formAction} className="flex flex-col gap-3" noValidate>
      <FormMessage state={state} />
      <Field label="Name" htmlFor={`${id}-name`} error={error} hint="For example “Competitors” or “Accounts to learn from”.">
        <div className="flex flex-col gap-3 sm:flex-row">
          <Input
            id={`${id}-name`}
            name="name"
            required
            maxLength={nameMax}
            autoComplete="off"
            defaultValue={state.values?.name ?? defaultName}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? `${id}-name-error` : `${id}-name-hint`}
          />
          <SubmitButton variant="primary">Create watchlist</SubmitButton>
        </div>
      </Field>
    </form>
  );
}

export function RenameWatchlistForm({ listId, name, nameMax }: { listId: string; name: string; nameMax: number }) {
  const [open, setOpen] = useState(false);
  const [state, formAction] = useActionState(async (previous: Parameters<typeof renameWatchlistAction>[0], formData: FormData) => {
    const result = await renameWatchlistAction(previous, formData);
    if (result.status === "success") setOpen(false);
    return result;
  }, IDLE_FORM_STATE);
  const id = useId();
  const error = state.fieldErrors?.name;
  if (!open) {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="secondary" size="sm" onClick={() => setOpen(true)}>
          Rename
        </Button>
        {state.status === "success" ? (
          <span role="status" className="text-small text-muted">
            {state.message}
          </span>
        ) : null}
      </div>
    );
  }
  return (
    <form action={formAction} className="flex w-full flex-col gap-3 sm:w-auto" noValidate>
      <input type="hidden" name="id" value={listId} />
      <FormMessage state={state.status === "error" ? state : IDLE_FORM_STATE} />
      <Field label="New name" htmlFor={`${id}-name`} error={error}>
        <Input
          id={`${id}-name`}
          name="name"
          required
          maxLength={nameMax}
          autoComplete="off"
          defaultValue={state.values?.name ?? name}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? `${id}-name-error` : undefined}
        />
      </Field>
      <div className="flex gap-2">
        <SubmitButton variant="primary" size="sm">
          Save name
        </SubmitButton>
        <Button variant="ghost" size="sm" onClick={() => setOpen(false)}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

export function DeleteWatchlistButton({ listId, name }: { listId: string; name: string }) {
  const [state, formAction] = useActionState(deleteWatchlistAction, IDLE_FORM_STATE);
  const [confirming, setConfirming] = useState(false);
  return (
    <div className="flex flex-col items-start gap-2">
      {confirming ? (
        <form action={formAction} className="flex flex-wrap items-center gap-2">
          <input type="hidden" name="id" value={listId} />
          <span className="text-small text-muted">Delete “{name}”? The creators and topics stay available.</span>
          <SubmitButton variant="danger" size="sm">
            Delete watchlist
          </SubmitButton>
          <Button variant="quiet" size="sm" onClick={() => setConfirming(false)}>
            Keep it
          </Button>
        </form>
      ) : (
        <Button variant="quiet" size="sm" onClick={() => setConfirming(true)} iconLeft={<Trash2 className="size-3.5" aria-hidden="true" />}>
          Delete
        </Button>
      )}
      <FormMessage state={state} />
    </div>
  );
}

/* ------------------------------------------------------------------------------------------------
 * Items
 * ---------------------------------------------------------------------------------------------- */

export function AddCreatorForm({ listId, disabled }: { listId: string; disabled?: boolean }) {
  const [state, formAction] = useActionState(addCreatorAction, IDLE_FORM_STATE);
  const id = useId();
  const error = state.fieldErrors?.handle;
  return (
    <form action={formAction} className="flex flex-col gap-3" noValidate>
      <input type="hidden" name="id" value={listId} />
      <Field label="Add a creator" htmlFor={`${id}-handle`} error={error} hint="A handle such as @name, or a link to the profile on X.">
        <div className="flex flex-col gap-3 sm:flex-row">
          <Input
            id={`${id}-handle`}
            name="handle"
            required
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            maxLength={300}
            placeholder="@name"
            disabled={disabled}
            defaultValue={state.status === "error" ? state.values?.handle : ""}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? `${id}-handle-error` : `${id}-handle-hint`}
          />
          <SubmitButton variant="secondary" disabled={disabled}>
            Add creator
          </SubmitButton>
        </div>
      </Field>
      <FormMessage state={state.fieldErrors ? { ...state, message: undefined } : state} />
    </form>
  );
}

export type TopicChoice = { id: string; name: string; group: "yours" | "public" };

export function AddTopicForm({ listId, topics, disabled }: { listId: string; topics: TopicChoice[]; disabled?: boolean }) {
  const [state, formAction] = useActionState(addTopicAction, IDLE_FORM_STATE);
  const id = useId();
  const yours = topics.filter((t) => t.group === "yours");
  const others = topics.filter((t) => t.group === "public");
  if (topics.length === 0) {
    return <p className="text-small text-muted">Every topic you can choose is already on this watchlist.</p>;
  }
  return (
    <form action={formAction} className="flex flex-col gap-3" noValidate>
      <input type="hidden" name="id" value={listId} />
      <Field label="Add a topic" htmlFor={`${id}-topic`} error={state.fieldErrors?.topic}>
        <div className="flex flex-col gap-3 sm:flex-row">
          <Select id={`${id}-topic`} name="topic" defaultValue="" disabled={disabled} required className="min-w-0">
            <option value="" disabled>
              Choose a topic
            </option>
            {yours.length > 0 ? (
              <optgroup label="Your topics">
                {yours.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </optgroup>
            ) : null}
            {others.length > 0 ? (
              <optgroup label="More topics">
                {others.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </optgroup>
            ) : null}
          </Select>
          <SubmitButton variant="secondary" disabled={disabled}>
            Add topic
          </SubmitButton>
        </div>
      </Field>
      <FormMessage state={state} />
    </form>
  );
}

export function RemoveItemButton({ listId, itemId, label }: { listId: string; itemId: string; label: string }) {
  const [state, formAction] = useActionState(removeWatchItemAction, IDLE_FORM_STATE);
  return (
    <form action={formAction} className="flex items-center gap-2">
      <input type="hidden" name="id" value={listId} />
      <input type="hidden" name="item" value={itemId} />
      {state.status === "error" ? (
        <span role="alert" className="text-small text-danger">
          {state.message}
        </span>
      ) : null}
      <SubmitButton variant="quiet" size="sm" iconLeft={<X className="size-3.5" aria-hidden="true" />}>
        Remove<span className="sr-only"> {label} from this watchlist</span>
      </SubmitButton>
    </form>
  );
}
