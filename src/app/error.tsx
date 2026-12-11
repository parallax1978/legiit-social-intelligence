"use client";

import Link from "next/link";
import { useEffect } from "react";
import { ProductMark } from "@/components/brand/LegiitLogo";
import { Button, ButtonLink } from "@/components/ui/Button";

/**
 * When a page fails to render. Says what happened and what to do, with a reference our team can
 * look up; it never shows the error's own text, which may hold internal details.
 */
export default function RootError({ error, retry }: { error: unknown; retry: () => void }) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  const digest = typeof error === "object" && error !== null && "digest" in error && typeof error.digest === "string" ? error.digest : null;

  return (
    <div className="flex min-h-full flex-1 flex-col">
      <header className="border-b border-line">
        <div className="page-x mx-auto flex h-16 w-full max-w-page items-center">
          <Link href="/" aria-label="Legiit Intelligence home" className="rounded-sm">
            <ProductMark />
          </Link>
        </div>
      </header>
      <main id="main" className="page-x mx-auto flex w-full max-w-page flex-1 flex-col justify-center py-16 sm:py-24">
        <div role="alert" className="max-w-2xl">
          <p className="text-small font-semibold text-accent">Something went wrong</p>
          <h1 className="mt-3 text-title text-fg sm:text-headline">This page did not load</h1>
          <p className="mt-4 text-lead text-muted">
            Something went wrong on our side, not yours. Try again; if it keeps happening, come back in a few minutes.
          </p>
          <div className="mt-8 flex flex-wrap items-center gap-3">
            <Button variant="primary" size="lg" onClick={() => retry()}>
              Try again
            </Button>
            <ButtonLink href="/" variant="ghost" size="lg">
              Go to the home page
            </ButtonLink>
          </div>
          {digest ? <p className="mt-8 text-small text-subtle">Reference for support: {digest}</p> : null}
        </div>
      </main>
      <footer className="border-t border-line">
        <p className="page-x mx-auto w-full max-w-page py-5 text-small text-subtle">Legiit Intelligence is independent and not affiliated with X Corp.</p>
      </footer>
    </div>
  );
}
