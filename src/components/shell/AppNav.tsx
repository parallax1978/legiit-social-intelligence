"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Bookmark, Search, Sparkles, Users } from "lucide-react";
import { cn } from "@/lib/ui/cn";

export const PRIMARY_NAV = [
  { href: "/today", label: "Today", icon: Sparkles },
  { href: "/research", label: "Research", icon: Search },
  { href: "/creators", label: "Creators", icon: Users },
  { href: "/saved", label: "Saved", icon: Bookmark },
] as const;

function isActive(pathname: string | null, href: string): boolean {
  return pathname !== null && (pathname === href || pathname.startsWith(`${href}/`));
}

/** Desktop: the four primary destinations in the top bar. */
export function TopNav({ className }: { className?: string }) {
  return <TopNavLinks pathname={usePathname()} className={className} />;
}

/**
 * The top bar's links before the current address is known (the static shell of pages whose
 * address carries data, such as /research/[id]); the active link is marked once it streams in.
 */
export function TopNavFallback({ className }: { className?: string }) {
  return <TopNavLinks pathname={null} className={className} />;
}

function TopNavLinks({ pathname, className }: { pathname: string | null; className?: string }) {
  return (
    <nav aria-label="Main" className={cn("hidden items-center gap-1 md:flex", className)}>
      {PRIMARY_NAV.map((item) => {
        const active = isActive(pathname, item.href);
        return (
          <Link
            key={item.href}
            href={item.href}
            aria-current={active ? "page" : undefined}
            className={cn(
              "relative inline-flex h-9 items-center rounded-md px-3 text-[0.9375rem] font-medium transition-colors duration-150",
              active ? "text-fg" : "text-muted hover:bg-[color-mix(in_srgb,var(--text)_5%,transparent)] hover:text-fg",
            )}
          >
            {item.label}
            {active ? <span aria-hidden="true" className="absolute inset-x-3 -bottom-[0.8125rem] h-0.5 rounded-full bg-brand-gradient" /> : null}
          </Link>
        );
      })}
    </nav>
  );
}

/** Phones: a bottom tab bar with the same four destinations. */
export function BottomTabs() {
  return <BottomTabLinks pathname={usePathname()} />;
}

/** The bottom tab bar before the current address is known (see TopNavFallback). */
export function BottomTabsFallback() {
  return <BottomTabLinks pathname={null} />;
}

function BottomTabLinks({ pathname }: { pathname: string | null }) {
  return (
    <nav
      aria-label="Main"
      className="fixed inset-x-0 bottom-0 z-40 border-t border-line bg-[var(--header-bg)] pb-[env(safe-area-inset-bottom)] backdrop-blur-xl md:hidden"
    >
      <ul className="mx-auto grid max-w-md grid-cols-4">
        {PRIMARY_NAV.map((item) => {
          const active = isActive(pathname, item.href);
          const Icon = item.icon;
          return (
            <li key={item.href}>
              <Link
                href={item.href}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "flex h-14 flex-col items-center justify-center gap-1 text-[0.6875rem] font-medium",
                  active ? "text-accent" : "text-muted",
                )}
              >
                <Icon className="size-5" strokeWidth={active ? 2.2 : 1.8} aria-hidden="true" />
                {item.label}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
