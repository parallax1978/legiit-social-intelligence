"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef } from "react";
import { cn } from "@/lib/ui/cn";

export const SETTINGS_NAV = [
  { href: "/settings", label: "Profile" },
  { href: "/settings/notifications", label: "Notifications" },
  { href: "/settings/security", label: "Security" },
  { href: "/settings/developer-keys", label: "Developer keys" },
  { href: "/settings/usage", label: "Usage" },
] as const;

function isActive(pathname: string, href: string): boolean {
  if (href === "/settings") return pathname === "/settings";
  // Deleting the account is reached from the security section.
  if (href === "/settings/security" && pathname.startsWith("/settings/delete-account")) return true;
  return pathname === href || pathname.startsWith(`${href}/`);
}

/** The settings sections as a row of tabs. Scrolls sideways on narrow screens. */
export function SettingsNav({ className }: { className?: string }) {
  const pathname = usePathname();
  const listRef = useRef<HTMLUListElement>(null);

  // On a narrow screen the current section can be off to the side: bring it into view (sideways only).
  useEffect(() => {
    const list = listRef.current;
    const current = list?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!list || !current || list.scrollWidth <= list.clientWidth) return;
    list.scrollTo({ left: Math.max(0, current.offsetLeft - (list.clientWidth - current.offsetWidth) / 2) });
  }, [pathname]);

  return (
    <nav aria-label="Settings" className={className}>
      {/* The hairline is an inset shadow so the active underline can sit on it without being clipped by the scroll box. */}
      <ul ref={listRef} className="relative flex items-center gap-1 overflow-x-auto shadow-[inset_0_-1px_0_var(--border)] [scrollbar-width:none]">
        {SETTINGS_NAV.map((item) => {
          const active = isActive(pathname, item.href);
          return (
            <li key={item.href} className="shrink-0">
              <Link
                href={item.href}
                aria-current={active ? "page" : undefined}
                className={cn(
                  // Inset focus ring: an outer one would be clipped by the scroll box.
                  "relative inline-flex h-11 items-center rounded-md px-3 text-[0.9375rem] font-medium transition-colors duration-150 focus-visible:shadow-[inset_0_0_0_2px_var(--accent)]",
                  active ? "text-fg" : "text-muted hover:text-fg",
                )}
              >
                {item.label}
                {active ? <span aria-hidden="true" className="absolute inset-x-3 bottom-0 h-0.5 rounded-full bg-brand-gradient" /> : null}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
