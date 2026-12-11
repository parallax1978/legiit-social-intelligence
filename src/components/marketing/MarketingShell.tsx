import { cookies } from "next/headers";
import { Suspense, type ReactNode } from "react";
import { MarketingFooter, MarketingHeader } from "@/components/shell/Frames";
import { isSessionCookieName } from "@/lib/auth/session-cookie";
import { cn } from "./cn";

/**
 * The frame of every public page: the quiet marketing header, the page, the footer (which carries
 * the "not affiliated with X Corp." line once per page).
 *
 * The header is prerendered in its signed-out form. Below Suspense it is swapped for the version
 * with "Open dashboard" when the visitor's browser holds a session cookie. That is a navigation
 * hint only, never an access decision: the dashboard checks the session itself, and a stale cookie
 * simply lands on the sign-in page. Checking the cookie's presence (rather than asking the sign-in
 * service) keeps public pages from spending the sign-in service's request budget on every view.
 */
export function MarketingShell({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-full flex-1 flex-col">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-3 focus:z-[60] focus:rounded-md focus:bg-surface focus:px-3 focus:py-2 focus:shadow-pop"
      >
        Skip to content
      </a>
      {/*
        Two stopgaps for the shared header, both reported to its owners:
        - On the narrowest phones its three controls do not fit beside the logo and the page scrolls
          sideways, so its "Sign in" link is hidden below 420px. "Create free account" leads to the
          sign-up page, which links to sign in.
        - The shared `cn` drops `text-white` from small primary buttons (it reads `text-small` as a
          colour), leaving dark text on the brand gradient in the light theme. Restore white here.
      */}
      <div className="contents max-[419px]:[&_header_a[href='/login']]:hidden [&_header_a.bg-brand-gradient]:text-white">
        <Suspense fallback={<MarketingHeader />}>
          <SessionAwareHeader />
        </Suspense>
      </div>
      <main id="main" tabIndex={-1} className="flex flex-1 flex-col outline-none">
        {children}
      </main>
      <MarketingFooter />
    </div>
  );
}

async function SessionAwareHeader() {
  const store = await cookies();
  const maybeSignedIn = store.getAll().some((cookie) => isSessionCookieName(cookie.name) && cookie.value !== "");
  return <MarketingHeader signedIn={maybeSignedIn} />;
}

/** A full-width band (its borders run edge to edge) holding content of the page width with the standard gutters. */
export function Band({ children, className, id, labelledBy }: { children: ReactNode; className?: string; id?: string; labelledBy?: string }) {
  return (
    <section id={id} aria-labelledby={labelledBy} className={cn("w-full", className)}>
      <div className="page-x mx-auto w-full max-w-page">{children}</div>
    </section>
  );
}

/** The opening of a public page: an optional kicker, the page title and a short lead. */
export function PageIntro({ kicker, title, children, className }: { kicker?: string; title: ReactNode; children?: ReactNode; className?: string }) {
  return (
    <header className={cn("page-x mx-auto w-full max-w-page pb-10 pt-12 sm:pb-14 sm:pt-16", className)}>
      <div className="max-w-3xl">
        {kicker ? <p className="text-small font-semibold text-accent">{kicker}</p> : null}
        <h1 className={cn("text-title text-fg sm:text-headline", kicker && "mt-3")}>{title}</h1>
        {children ? <div className="mt-4 max-w-2xl text-lead text-muted">{children}</div> : null}
      </div>
    </header>
  );
}
