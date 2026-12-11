"use client";

import { Pencil, Trash2 } from "lucide-react";
import { useActionState, useId, useState } from "react";
import type { FormState } from "@/lib/auth/form-state";
import { FormMessage } from "@/components/auth/FormMessage";
import { Button } from "@/components/ui/Button";
import { Field, Input, Textarea } from "@/components/ui/Field";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { IDLE_FORM_STATE } from "@/lib/auth/form-state";
import { removeSavedItemAction, updateSavedItemAction } from "./actions";

/**
 * Edit the note and tags of one saved item, or remove it. The note and tags are the customer's own
 * text and are shown as plain text only.
 */
export function SavedItemControls({
  id,
  title,
  note,
  tags,
  noteMax,
}: {
  id: string;
  /** What the item is, for button names read by screen readers. */
  title: string;
  note: string | null;
  tags: string[];
  noteMax: number;
}) {
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [edit, editAction] = useActionState(async (previous: FormState, formData: FormData) => {
    const result = await updateSavedItemAction(previous, formData);
    // Close the editor once the change is saved.
    if (result.status === "success") setEditing(false);
    return result;
  }, IDLE_FORM_STATE);
  const [remove, removeAction] = useActionState(removeSavedItemAction, IDLE_FORM_STATE);
  const fieldId = useId();

  if (remove.status === "success") {
    return (
      <p role="status" className="text-small text-muted">
        {remove.message}
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      {editing ? (
        <form action={editAction} className="flex flex-col gap-3 rounded-md border border-line bg-sunken p-4">
          <input type="hidden" name="id" value={id} />
          <FormMessage state={edit.status === "error" ? edit : IDLE_FORM_STATE} />
          <Field label="Note" htmlFor={`${fieldId}-note`} optional hint={`Up to ${noteMax} characters.`}>
            <Textarea id={`${fieldId}-note`} name="note" rows={3} maxLength={noteMax} defaultValue={edit.status === "error" ? edit.values?.note : (note ?? "")} />
          </Field>
          <Field label="Tags" htmlFor={`${fieldId}-tags`} optional hint="Separate with commas.">
            <Input id={`${fieldId}-tags`} name="tags" autoComplete="off" defaultValue={edit.status === "error" ? edit.values?.tags : tags.join(", ")} />
          </Field>
          <div className="flex flex-wrap gap-2">
            <SubmitButton variant="primary" size="sm">
              Save changes
            </SubmitButton>
            <Button variant="ghost" size="sm" onClick={() => setEditing(false)}>
              Cancel
            </Button>
          </div>
        </form>
      ) : null}

      <div className="flex flex-wrap items-center gap-1">
        {!editing ? (
          <Button variant="quiet" size="sm" onClick={() => setEditing(true)} iconLeft={<Pencil className="size-3.5" aria-hidden="true" />}>
            {note || tags.length > 0 ? "Edit note and tags" : "Add note or tags"}
            <span className="sr-only"> for {title}</span>
          </Button>
        ) : null}
        {confirming ? (
          <form action={removeAction} className="flex flex-wrap items-center gap-2">
            <input type="hidden" name="id" value={id} />
            <span className="text-small text-muted">Remove from Saved?</span>
            <SubmitButton variant="danger" size="sm">
              Remove
            </SubmitButton>
            <Button variant="quiet" size="sm" onClick={() => setConfirming(false)}>
              Keep
            </Button>
          </form>
        ) : (
          <Button variant="quiet" size="sm" onClick={() => setConfirming(true)} iconLeft={<Trash2 className="size-3.5" aria-hidden="true" />}>
            Remove<span className="sr-only"> {title}</span>
          </Button>
        )}
        {edit.status === "success" && !editing ? (
          <span role="status" className="ml-1 text-small text-muted">
            {edit.message}
          </span>
        ) : null}
      </div>
      <FormMessage state={remove.status === "error" ? remove : IDLE_FORM_STATE} />
    </div>
  );
}
