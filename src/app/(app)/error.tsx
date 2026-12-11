"use client";

import { useEffect } from "react";
import { ErrorState } from "@/components/ui/Basics";
import { Button, ButtonLink } from "@/components/ui/Button";

/**
 * A signed-in page failed to load. Says what happened and what to do, without internal detail;
 * the reference lets support find the server log entry.
 */
export default function AppError({ error, retry }: { error: unknown; retry: () => void }) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  const digest = error instanceof Error && "digest" in error && typeof error.digest === "string" ? error.digest : null;

  return (
    <main className="page-x mx-auto w-full max-w-reading flex-1 py-16">
      <ErrorState
        title="This page didn't load"
        action={
          <div className="flex flex-wrap justify-center gap-3">
            <Button variant="primary" onClick={() => retry()}>
              Try again
            </Button>
            <ButtonLink href="/today" variant="ghost">
              Go to your dashboard
            </ButtonLink>
          </div>
        }
      >
        Something went wrong on our side. Nothing you saved is lost. Try again in a moment.
        {digest ? <span className="mt-3 block text-small text-subtle">Reference: {digest}</span> : null}
      </ErrorState>
    </main>
  );
}
