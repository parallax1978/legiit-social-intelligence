"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@/lib/ui/cn";

export const ADMIN_NAV = [
  { href: "/admin", label: "Overview" },
  { href: "/admin/costs", label: "Costs" },
  { href: "/admin/controls", label: "Controls" },
  { href: "/admin/agents", label: "Agents" },
  { href: "/admin/queue", label: "Queue" },
  { href: "/admin/customers", label: "Customers" },
  { href: "/admin/data", label: "Data" },
  { href: "/admin/health", label: "Health" },
] as const;

function isActive(pathname: string, href: string): boolean {
  if (href === "/admin") return pathname === "/admin";
  return pathname === href || pathname.startsWith(`${href}/`);
}

/** The console's sections. Scrolls sideways on narrow screens. */
export function AdminNav({ className }: { className?: string }) {
  const pathname = usePathname();
  return (
    <nav aria-label="Console" className={cn("-mx-1 flex items-center gap-1 overflow-x-auto", className)}>
      {ADMIN_NAV.map((item) => {
        const active = isActive(pathname, item.href);
        return (
          <Link
            key={item.href}
            href={item.href}
            aria-current={active ? "page" : undefined}
            className={cn(
              "relative inline-flex h-9 shrink-0 items-center rounded-md px-3 text-[0.9375rem] font-medium transition-colors duration-150",
              active ? "bg-sunken text-fg" : "text-muted hover:bg-[color-mix(in_srgb,var(--text)_5%,transparent)] hover:text-fg",
            )}
          >
            {item.label}
          </Link>
        );
      })}
    </nav>
  );
}
