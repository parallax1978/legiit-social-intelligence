"use client";

import { useActionState, useState } from "react";
import { revokeApiKeyAction } from "@/app/(app)/settings/actions";
import { Notice } from "@/components/ui/Basics";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { IDLE_REVOKE_KEY } from "./types";

/**
 * "Revoke" for one key, with a confirmation that says what stops working. Revoking cannot be
 * undone: anything still using the key needs a new one.
 */
export function RevokeKeyButton({ keyId, name, forExtension }: { keyId: string; name: string; forExtension: boolean }) {
  const [state, formAction] = useActionState(revokeApiKeyAction, IDLE_REVOKE_KEY);
  const [open, setOpen] = useState(false);

  return (
    <>
      <Button variant="danger" size="sm" onClick={() => setOpen(true)} aria-label={`Revoke ${name}`}>
        Revoke
      </Button>
      <Dialog
        open={open && state.status !== "revoked"}
        onClose={() => setOpen(false)}
        title={`Revoke “${name}”?`}
        size="sm"
        footer={
          <>
            <Button variant="ghost" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <form action={formAction}>
              <input type="hidden" name="keyId" value={keyId} />
              <SubmitButton variant="danger">Revoke key</SubmitButton>
            </form>
          </>
        }
      >
        <div className="flex flex-col gap-3 text-[0.9375rem] text-muted">
          <p>
            {forExtension
              ? "The browser extension using this key is disconnected straight away."
              : "Any script, app or assistant using this key stops working straight away."}{" "}
            This can&rsquo;t be undone: to connect again, create a new key.
          </p>
          <p>Your research, reports and saved items are not affected.</p>
          {state.status === "error" ? (
            <Notice tone="danger" role="alert">
              {state.message}
            </Notice>
          ) : null}
        </div>
      </Dialog>
    </>
  );
}
