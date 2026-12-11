import Link from "next/link";
import type { ReactNode } from "react";
import { ProductMark } from "@/components/brand/LegiitLogo";
import { Skeleton, SkeletonText } from "@/components/ui/Basics";
import { cn } from "@/lib/ui/cn";

/**
 * The frame of every account screen (sign up, sign in, email links, email preferences): the
 * product mark linking home, one centred card, and nothing else to distract from the form.
 * Server component; renders no request data, so it is part of the static shell.
 */
export function AuthFrame({ children, wide = false }: { children: ReactNode; wide?: boolean }) {
  return (
    <div className="flex min-h-full flex-1 flex-col bg-sunken">
      <header className="page-x mx-auto flex w-full max-w-page items-center justify-between gap-4 py-5 sm:py-7">
        <Link href="/" aria-label="Legiit Intelligence home" className="rounded-sm">
          <ProductMark />
        </Link>
        <Link href="/" className="rounded-sm text-small text-muted transition-colors hover:text-fg">
          Back to home
        </Link>
      </header>
      <main className="page-x flex flex-1 justify-center pb-16 pt-2 sm:pt-8">
        <div className={cn("w-full", wide ? "max-w-xl" : "max-w-[27rem]")}>{children}</div>
      </main>
    </div>
  );
}

/** The card that holds one account step: a heading, one or two plain sentences, the form, links. */
export function AuthCard({
  title,
  description,
  children,
  footer,
}: {
  title: string;
  description?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <section className="animate-rise-in">
      <div className="rounded-lg border border-line bg-surface px-5 py-7 shadow-sm sm:px-8 sm:py-9">
        <h1 className="text-title text-fg">{title}</h1>
        {description ? <div className="mt-2 text-muted">{description}</div> : null}
        {children ? <div className="mt-7">{children}</div> : null}
      </div>
      {footer ? <div className="mt-6 flex flex-col items-center gap-2 text-center text-small text-muted">{footer}</div> : null}
    </section>
  );
}

/** What an account card looks like while its content is on the way. */
export function AuthCardSkeleton() {
  return (
    <div aria-hidden="true" className="rounded-lg border border-line bg-surface px-5 py-7 shadow-sm sm:px-8 sm:py-9">
      <Skeleton className="h-8 w-2/3" />
      <SkeletonText lines={2} className="mt-4" />
      <Skeleton className="mt-8 h-11 w-full" />
      <Skeleton className="mt-4 h-11 w-full" />
    </div>
  );
}

/** A plain text link inside the account screens. */
export function AuthLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <Link href={href} className="font-medium text-accent underline-offset-4 hover:underline">
      {children}
    </Link>
  );
}
