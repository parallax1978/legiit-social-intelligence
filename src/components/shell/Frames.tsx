import Link from "next/link";
import { Suspense, type ReactNode } from "react";
import { ProductMark } from "@/components/brand/LegiitLogo";
import { ButtonLink } from "@/components/ui/Button";
import { cn } from "@/lib/ui/cn";
import { BottomTabs, BottomTabsFallback, TopNav, TopNavFallback } from "./AppNav";

/**
 * The signed-in product frame: a slim top bar on desktop, a bottom tab bar on phones.
 * `account` is the account menu (rendered by the caller inside a Suspense boundary).
 */
export function AppFrame({ account, children }: { account: ReactNode; children: ReactNode }) {
  return (
    <div className="flex min-h-full flex-1 flex-col">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-3 focus:z-[60] focus:rounded-md focus:bg-surface focus:px-3 focus:py-2 focus:shadow-pop"
      >
        Skip to content
      </a>
      <header className="sticky top-0 z-40 border-b border-line bg-[var(--header-bg)] backdrop-blur-xl">
        <div className="page-x mx-auto flex h-[3.75rem] w-full max-w-page items-center gap-6">
          <Link href="/today" aria-label="Legiit Intelligence — Today" className="shrink-0 rounded-sm">
            <ProductMark />
          </Link>
          {/* The current address is request data on some pages: the links render at once, the active one streams in. */}
          <Suspense fallback={<TopNavFallback className="ml-2" />}>
            <TopNav className="ml-2" />
          </Suspense>
          <div className="ml-auto flex items-center gap-3">
            <ButtonLink href="/research" variant="primary" size="sm" className="hidden sm:inline-flex">
              New research
            </ButtonLink>
            {account}
          </div>
        </div>
      </header>
      <div id="main" className="flex flex-1 flex-col pb-20 md:pb-0">
        {children}
      </div>
      <Suspense fallback={<BottomTabsFallback />}>
        <BottomTabs />
      </Suspense>
    </div>
  );
}

/** Standard page body: a title block and content inside the page width. */
export function Page({
  title,
  description,
  actions,
  width = "page",
  children,
  className,
}: {
  title?: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  width?: "page" | "reading" | "narrow";
  children: ReactNode;
  className?: string;
}) {
  const max = width === "reading" ? "max-w-reading" : width === "narrow" ? "max-w-xl" : "max-w-page";
  return (
    <main className={cn("page-x mx-auto w-full flex-1 py-8 sm:py-10", max, className)}>
      {title ? (
        <header className="mb-8 flex flex-wrap items-end justify-between gap-x-6 gap-y-4">
          <div className="min-w-0">
            <h1 className="text-title text-fg">{title}</h1>
            {description ? <p className="mt-2 max-w-2xl text-lead text-muted">{description}</p> : null}
          </div>
          {actions ? <div className="flex shrink-0 items-center gap-3">{actions}</div> : null}
        </header>
      ) : null}
      {children}
    </main>
  );
}

const MARKETING_LINKS = [
  { href: "/#how-it-works", label: "How it works" },
  { href: "/topics", label: "Topics" },
  { href: "/rankings", label: "Rankings" },
  { href: "/platforms", label: "Platforms" },
  { href: "/developers", label: "Developers" },
];

/** Public pages: a quiet header with one primary action. */
export function MarketingHeader({ signedIn = false }: { signedIn?: boolean }) {
  return (
    <header className="sticky top-0 z-40 border-b border-transparent bg-[var(--header-bg)] backdrop-blur-xl [&:not(:hover)]:border-line/60">
      <div className="page-x mx-auto flex h-16 w-full max-w-page items-center gap-4 sm:gap-8">
        <Link href="/" aria-label="Legiit Intelligence home" className="shrink-0 rounded-sm">
          <ProductMark />
        </Link>
        <nav aria-label="Site" className="hidden items-center gap-1 md:flex">
          {MARKETING_LINKS.map((l) => (
            <Link
              key={l.href}
              href={l.href}
              className="inline-flex h-9 items-center rounded-md px-3 text-[0.9375rem] font-medium text-muted transition-colors hover:text-fg"
            >
              {l.label}
            </Link>
          ))}
        </nav>
        <div className="ml-auto flex items-center gap-2">
          {signedIn ? (
            <ButtonLink href="/today" variant="primary" size="sm">
              Open dashboard
            </ButtonLink>
          ) : (
            <>
              <ButtonLink href="/login" variant="ghost" size="sm">
                Sign in
              </ButtonLink>
              <ButtonLink href="/signup" variant="primary" size="sm">
                <span className="max-[419px]:hidden">Create free account</span>
                <span className="min-[420px]:hidden">Join free</span>
              </ButtonLink>
            </>
          )}
        </div>
      </div>
    </header>
  );
}

export function MarketingFooter() {
  return (
    <footer className="mt-auto border-t border-line">
      <div className="page-x mx-auto grid w-full max-w-page gap-10 py-12 md:grid-cols-[1.4fr_1fr_1fr_1fr]">
        <div>
          <ProductMark size="sm" />
          <p className="mt-4 max-w-xs text-small text-muted">
            Research on what is genuinely working on social media, with the evidence shown for every claim.
          </p>
        </div>
        <FooterColumn
          title="Product"
          links={[
            { href: "/#how-it-works", label: "How it works" },
            { href: "/topics", label: "Topics" },
            { href: "/creators", label: "Creator check" },
            { href: "/rankings", label: "Creator rankings" },
            { href: "/platforms", label: "Platforms" },
          ]}
        />
        <FooterColumn
          title="Build with it"
          links={[
            { href: "/developers", label: "API" },
            { href: "/developers#mcp", label: "MCP server" },
            { href: "/developers#extension", label: "Browser extension" },
          ]}
        />
        <FooterColumn
          title="Legal"
          links={[
            { href: "/privacy", label: "Privacy" },
            { href: "/terms", label: "Terms" },
            { href: "/removal", label: "Request removal" },
          ]}
        />
      </div>
      <div className="border-t border-line">
        <div className="page-x mx-auto flex w-full max-w-page flex-wrap items-center justify-between gap-x-6 gap-y-2 py-5 text-small text-subtle">
          <p>© Legiit. All rights reserved.</p>
          <p>Legiit Intelligence is independent and not affiliated with X Corp.</p>
        </div>
      </div>
    </footer>
  );
}

function FooterColumn({ title, links }: { title: string; links: { href: string; label: string }[] }) {
  return (
    <div>
      <p className="text-small font-semibold text-fg">{title}</p>
      <ul className="mt-3 flex flex-col gap-2.5">
        {links.map((l) => (
          <li key={l.href}>
            <Link href={l.href} className="text-small text-muted hover:text-fg">
              {l.label}
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}
