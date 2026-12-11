"use client";

import Link from "next/link";
import { useActionState, useId, useState } from "react";
import { FormMessage } from "@/components/auth/FormMessage";
import { Notice } from "@/components/ui/Basics";
import { Button } from "@/components/ui/Button";
import { Field, Input, Select } from "@/components/ui/Field";
import { CopyButton } from "@/components/ui/Small";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { IDLE_FORM_STATE } from "@/lib/auth/form-state";
import {
  confirmVerificationAction,
  leaveRankingsAction,
  refreshReportAction,
  requestReportAction,
  startVerificationAction,
  watchCreatorAction,
} from "./actions";

/* ------------------------------------------------------------------------------------------------
 * Get a report on any public account
 * ---------------------------------------------------------------------------------------------- */

export function CreatorLookupForm({ defaultHandle = "" }: { defaultHandle?: string }) {
  const [state, formAction] = useActionState(requestReportAction, IDLE_FORM_STATE);
  const id = useId();
  const inputId = `${id}-handle`;
  return (
    <form action={formAction} className="flex flex-col gap-4" noValidate>
      <FormMessage state={state} />
      <Field
        label="X account"
        htmlFor={inputId}
        hint="A handle such as @name, or a link to the profile. Any public account works."
        error={state.fieldErrors?.handle}
      >
        <div className="flex flex-col gap-3 sm:flex-row">
          <Input
            id={inputId}
            name="handle"
            required
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            inputMode="text"
            maxLength={300}
            placeholder="@name or x.com/name"
            defaultValue={state.values?.handle ?? defaultHandle}
            aria-invalid={state.fieldErrors?.handle ? true : undefined}
            aria-describedby={state.fieldErrors?.handle ? `${inputId}-error` : `${inputId}-hint`}
          />
          <SubmitButton variant="primary" size="lg" className="sm:w-auto">
            Get report
          </SubmitButton>
        </div>
      </Field>
    </form>
  );
}

/* ------------------------------------------------------------------------------------------------
 * Ask for a newer report
 * ---------------------------------------------------------------------------------------------- */

export function RefreshReportForm({ handle, label = "Get a newer report" }: { handle: string; label?: string }) {
  const [state, formAction] = useActionState(refreshReportAction, IDLE_FORM_STATE);
  return (
    <form action={formAction} className="flex flex-col items-start gap-3">
      <input type="hidden" name="handle" value={handle} />
      <SubmitButton variant="secondary">{label}</SubmitButton>
      <FormMessage state={state} />
    </form>
  );
}

/* ------------------------------------------------------------------------------------------------
 * Watch this creator
 * ---------------------------------------------------------------------------------------------- */

export type WatchlistChoice = { id: string; name: string; itemCount: number };

const NEW_LIST = "new";
const DEFAULT_LIST_NAME = "Creators I watch";

export function WatchCreatorForm({ handle, lists, canCreate }: { handle: string; lists: WatchlistChoice[]; canCreate: boolean }) {
  const [state, formAction] = useActionState(watchCreatorAction, IDLE_FORM_STATE);
  const [choice, setChoice] = useState<string>(lists[0]?.id ?? NEW_LIST);
  const id = useId();
  const watchedIn = state.status === "success" ? state.values?.watchlist : undefined;
  const creatingNew = choice === NEW_LIST;
  return (
    <form action={formAction} className="flex flex-col gap-4">
      <input type="hidden" name="handle" value={handle} />
      {lists.length > 0 ? (
        <Field label="Watchlist" htmlFor={`${id}-list`}>
          <Select id={`${id}-list`} name="watchlist" value={choice} onChange={(e) => setChoice(e.target.value)}>
            {lists.map((l) => (
              <option key={l.id} value={l.id}>
                {l.name}
              </option>
            ))}
            {canCreate ? <option value={NEW_LIST}>New watchlist…</option> : null}
          </Select>
        </Field>
      ) : (
        <input type="hidden" name="watchlist" value={NEW_LIST} />
      )}
      {creatingNew ? (
        <Field label="Name of the new watchlist" htmlFor={`${id}-name`}>
          <Input id={`${id}-name`} name="name" maxLength={60} defaultValue={DEFAULT_LIST_NAME} autoComplete="off" />
        </Field>
      ) : null}
      <div>
        <SubmitButton variant="secondary">Watch @{handle}</SubmitButton>
      </div>
      {state.status === "success" ? (
        <Notice tone="positive" role="status">
          <p>{state.message}</p>
          {watchedIn ? (
            <p className="mt-1.5">
              <Link href={`/watchlists/${watchedIn}`} className="font-medium text-accent underline-offset-2 hover:underline">
                Open the watchlist
              </Link>
            </p>
          ) : null}
        </Notice>
      ) : (
        <FormMessage state={state} />
      )}
    </form>
  );
}

/* ------------------------------------------------------------------------------------------------
 * Join the rankings: get a personal code, put it in the bio, ask us to look
 * ---------------------------------------------------------------------------------------------- */

export function JoinRankings({ defaultHandle = "" }: { defaultHandle?: string }) {
  const [start, startAction] = useActionState(startVerificationAction, IDLE_FORM_STATE);
  const [check, checkAction] = useActionState(confirmVerificationAction, IDLE_FORM_STATE);
  const id = useId();
  const inputId = `${id}-handle`;
  const code = start.status === "success" ? start.values?.code : undefined;
  const handle = start.status === "success" ? start.values?.handle : undefined;
  const instructions = start.status === "success" ? start.values?.instructions : undefined;

  return (
    <div className="flex flex-col gap-8">
      <form action={startAction} className="flex flex-col gap-4" noValidate>
        <p className="text-item text-fg">
          <span className="mr-2 text-subtle">1.</span>Which account?
        </p>
        <FormMessage state={start.status === "error" ? start : IDLE_FORM_STATE} />
        <Field label="Your X account" htmlFor={inputId} hint="The account must be yours: you will add a short code to its bio." error={start.fieldErrors?.handle}>
          <div className="flex flex-col gap-3 sm:flex-row">
            <Input
              id={inputId}
              name="handle"
              required
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              maxLength={300}
              placeholder="@name"
              defaultValue={start.values?.handle ?? defaultHandle}
              aria-invalid={start.fieldErrors?.handle ? true : undefined}
              aria-describedby={start.fieldErrors?.handle ? `${inputId}-error` : `${inputId}-hint`}
            />
            <SubmitButton variant={code ? "secondary" : "primary"}>{code ? "Get the code again" : "Get my code"}</SubmitButton>
          </div>
        </Field>
      </form>

      {code && handle ? (
        <div className="flex flex-col gap-4 rounded-lg border border-line bg-surface p-5 sm:p-6">
          <p className="text-item text-fg">
            <span className="mr-2 text-subtle">2.</span>Add this code to the bio of @{handle}
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <code className="nums rounded-md border border-line-strong bg-sunken px-3 py-2 text-[1.0625rem] font-semibold tracking-wide text-fg">{code}</code>
            <CopyButton value={code} label="Copy code" />
          </div>
          {instructions ? <p className="max-w-2xl text-muted">{instructions}</p> : null}
          <p className="text-small text-subtle">
            Listing shows only that someone with access to the bio added the code when we looked. It doesn&apos;t say anything else about who runs
            the account.
          </p>
          <form action={checkAction} className="flex flex-col items-start gap-3">
            <input type="hidden" name="handle" value={handle} />
            <p className="text-item text-fg">
              <span className="mr-2 text-subtle">3.</span>When the code is in the bio
            </p>
            <SubmitButton variant="primary">Check bio</SubmitButton>
          </form>
          <FormMessage state={check} />
        </div>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------------------------------------
 * Leave the rankings
 * ---------------------------------------------------------------------------------------------- */

export function LeaveRankingsButton({ handle }: { handle: string }) {
  const [state, formAction] = useActionState(leaveRankingsAction, IDLE_FORM_STATE);
  const [confirming, setConfirming] = useState(false);
  if (state.status === "success") {
    return (
      <Notice tone="positive" role="status">
        {state.message}
      </Notice>
    );
  }
  return (
    <div className="flex flex-col items-start gap-2">
      {confirming ? (
        <form action={formAction} className="flex flex-wrap items-center gap-2">
          <input type="hidden" name="handle" value={handle} />
          <span className="text-small text-muted">Take @{handle} out of the rankings?</span>
          <SubmitButton variant="danger" size="sm">
            Yes, leave
          </SubmitButton>
          <Button variant="quiet" size="sm" onClick={() => setConfirming(false)}>
            Keep listed
          </Button>
        </form>
      ) : (
        <Button variant="quiet" size="sm" onClick={() => setConfirming(true)}>
          Leave the rankings
        </Button>
      )}
      <FormMessage state={state} />
    </div>
  );
}
