"use client";

import { useEffect } from "react";
import { ErrorState } from "@/components/ui/Basics";
import { Button, ButtonLink } from "@/components/ui/Button";

/** The creator page failed to load. No internal detail; one next step. */
export default function CreatorError({ error, retry }: { error: unknown; retry: () => void }) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  const digest = error instanceof Error && "digest" in error && typeof error.digest === "string" ? error.digest : null;

  return (
    <main className="page-x mx-auto w-full max-w-reading flex-1 py-16">
      <ErrorState
        title="This creator page didn't load"
        action={
          <div className="flex flex-wrap justify-center gap-3">
            <Button variant="primary" onClick={() => retry()}>
              Try again
            </Button>
            <ButtonLink href="/rankings" variant="ghost">
              See the creator rankings
            </ButtonLink>
          </div>
        }
      >
        Something went wrong on our side. Try again in a moment.
        {digest ? <span className="mt-3 block text-small text-subtle">Reference: {digest}</span> : null}
      </ErrorState>
    </main>
  );
}
