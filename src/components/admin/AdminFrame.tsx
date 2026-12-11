import Link from "next/link";
import type { ReactNode } from "react";
import { ProductMark } from "@/components/brand/LegiitLogo";
import { Skeleton, SkeletonText } from "@/components/ui/Basics";
import { requireAdmin } from "@/lib/auth/actor";
import { AdminNav } from "./AdminNav";

/** The console frame: brand, the console's sections, who is signed in, and the way back. */
export function AdminFrame({ email, children }: { email: string | null; children: ReactNode }) {
  return (
    <div className="flex min-h-full flex-1 flex-col bg-bg">
      <header className="sticky top-0 z-40 border-b border-line bg-[var(--header-bg)] backdrop-blur-xl">
        <div className="page-x mx-auto flex w-full max-w-page flex-col gap-2 py-3 md:flex-row md:items-center md:gap-6">
          <div className="flex items-center gap-3">
            <Link href="/admin" aria-label="Operator console" className="shrink-0 rounded-sm">
              <ProductMark size="sm" />
            </Link>
            <span className="rounded-sm bg-sunken px-2 py-1 text-label uppercase text-muted">Console</span>
          </div>
          <AdminNav className="md:ml-2" />
          <div className="flex items-center gap-3 text-small text-muted md:ml-auto">
            {email ? <span className="max-w-[16rem] truncate">{email}</span> : null}
            <Link href="/today" className="font-medium text-fg hover:underline">
              Back to the app
            </Link>
          </div>
        </div>
      </header>
      <main id="main" className="page-x mx-auto w-full max-w-page flex-1 py-8">
        {children}
      </main>
    </div>
  );
}

/**
 * Renders the frame only for an operator. Everyone else gets the ordinary "not found" page, and
 * nothing console-specific is in the page that is sent before this check.
 */
export async function AdminGate({ children }: { children: ReactNode }) {
  const actor = await requireAdmin();
  return <AdminFrame email={actor.email}>{children}</AdminFrame>;
}

/** Neutral placeholder shown while the operator check runs. Says nothing about the console. */
export function GateFallback() {
  return (
    <div className="page-x mx-auto w-full max-w-page flex-1 py-10" aria-busy="true">
      <Skeleton className="h-8 w-48" />
      <SkeletonText lines={4} className="mt-6 max-w-2xl" />
    </div>
  );
}

/** Placeholder for a console page while its data loads. */
export function PageFallback() {
  return (
    <div aria-busy="true" className="flex flex-col gap-6">
      <Skeleton className="h-8 w-56" />
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {Array.from({ length: 4 }, (_, i) => (
          <Skeleton key={i} className="h-24" />
        ))}
      </div>
      <SkeletonText lines={6} />
    </div>
  );
}
