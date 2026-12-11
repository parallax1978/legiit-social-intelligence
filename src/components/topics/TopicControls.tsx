"use client";

import { useActionState, useState, useTransition } from "react";
import { Plus, X } from "lucide-react";
import { addTopicAction, followTopicAction, removeTopicAction } from "@/app/(app)/today/actions";
import { IDLE_FORM, type ActionResult } from "@/components/today/action-types";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Field";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { clsx as cn } from "clsx";

const FAILED = "That did not work just now. Please try again in a moment.";

/** Add a topic: a short subject is followed at once; a longer description is turned into topics. */
export function AddTopicForm({ disabled = false, disabledReason, className }: { disabled?: boolean; disabledReason?: string; className?: string }) {
  const [state, formAction] = useActionState(addTopicAction, IDLE_FORM);
  const error = state.status === "error" ? state.message : null;
  const done = state.status === "ok" ? state.message : null;
  const describedBy = error ? "add-topic-error" : done ? "add-topic-done" : "add-topic-hint";
  return (
    <form action={formAction} className={cn("flex flex-col gap-2", className)}>
      <label htmlFor="add-topic" className="text-small font-medium text-fg">
        Add a topic
      </label>
      <div className="flex gap-2">
        <Input
          key={`${state.status}:${state.value}`}
          id="add-topic"
          name="topic"
          defaultValue={state.value}
          placeholder="e.g. email marketing for online shops"
          maxLength={1500}
          required
          disabled={disabled}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy}
          className="h-9 min-w-0 flex-1"
        />
        <SubmitButton variant="secondary" size="sm" className="h-9" disabled={disabled} aria-label="Add topic">
          Add
        </SubmitButton>
      </div>
      {error ? (
        <p id="add-topic-error" role="alert" className="text-small text-danger">
          {error}
        </p>
      ) : done ? (
        <p id="add-topic-done" role="status" className="text-small text-positive">
          {done}
        </p>
      ) : (
        <p id="add-topic-hint" className="text-small text-subtle">
          {disabled && disabledReason ? disabledReason : "A subject in a few words. A longer description of what you create works too."}
        </p>
      )}
    </form>
  );
}

/** Stop following one topic. The list refreshes when it is done. */
export function RemoveTopicButton({ topicId, name }: { topicId: string; name: string }) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  return (
    <span className="flex shrink-0 flex-col items-end">
      <Button
        variant="quiet"
        size="sm"
        className="size-8 px-0"
        pending={pending}
        aria-label={`Stop following ${name}`}
        title={`Stop following ${name}`}
        onClick={() => {
          setError(null);
          start(async () => {
            const result: ActionResult | undefined = await removeTopicAction(topicId);
            if (!result?.ok) setError(result?.message ?? FAILED);
          });
        }}
      >
        {pending ? null : <X className="size-4" aria-hidden="true" />}
      </Button>
      {error ? (
        <span role="alert" className="max-w-40 text-right text-[0.75rem] text-danger">
          {error}
        </span>
      ) : null}
    </span>
  );
}

/** Follow a suggested topic with one click. `follow` defaults to the dashboard's action. */
export function FollowTopicButton({
  topicId,
  name,
  disabled = false,
  follow = followTopicAction,
}: {
  topicId: string;
  name: string;
  disabled?: boolean;
  follow?: (topicId: string) => Promise<ActionResult>;
}) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  return (
    <span className="inline-flex flex-col items-start">
      <button
        type="button"
        disabled={disabled || pending}
        aria-busy={pending || undefined}
        onClick={() => {
          setError(null);
          start(async () => {
            const result: ActionResult | undefined = await follow(topicId);
            if (!result?.ok) setError(result?.message ?? FAILED);
          });
        }}
        className={cn(
          "inline-flex h-8 items-center gap-1.5 rounded-full border border-line-strong bg-surface px-3 text-small font-medium text-fg",
          "transition-colors duration-150 hover:border-accent hover:text-accent disabled:opacity-55",
        )}
      >
        <Plus className="size-3.5" aria-hidden="true" />
        <span className="sr-only">Follow </span>
        {name}
      </button>
      {error ? (
        <span role="alert" className="mt-1 text-[0.75rem] text-danger">
          {error}
        </span>
      ) : null}
    </span>
  );
}
