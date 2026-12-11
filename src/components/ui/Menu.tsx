"use client";

import Link from "next/link";
import { createContext, use, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { cn } from "@/lib/ui/cn";

const MenuContext = createContext<{ close: () => void } | null>(null);

/**
 * A small dropdown menu. Opens on click, closes on Escape, outside click or selection;
 * arrow keys move between items.
 */
export function Menu({
  trigger,
  label,
  align = "end",
  children,
  className,
  triggerClassName,
}: {
  trigger: ReactNode;
  /** Accessible name of the trigger. */
  label: string;
  align?: "start" | "end";
  children: ReactNode;
  className?: string;
  triggerClassName?: string;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const id = useId();

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        root.current?.querySelector<HTMLElement>("[data-menu-trigger]")?.focus();
      }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        const items = Array.from(list.current?.querySelectorAll<HTMLElement>("[role=menuitem]:not([aria-disabled=true])") ?? []);
        if (items.length === 0) return;
        e.preventDefault();
        const i = items.indexOf(document.activeElement as HTMLElement);
        const next = e.key === "ArrowDown" ? (i + 1) % items.length : (i - 1 + items.length) % items.length;
        items[next]?.focus();
      }
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div ref={root} className={cn("relative inline-flex", className)}>
      <button
        type="button"
        data-menu-trigger
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-label={label}
        onClick={() => setOpen((v) => !v)}
        className={cn("inline-flex items-center rounded-md", triggerClassName)}
      >
        {trigger}
      </button>
      {open ? (
        <div
          ref={list}
          id={id}
          role="menu"
          aria-label={label}
          className={cn(
            "absolute top-[calc(100%+0.375rem)] z-50 min-w-56 animate-rise-in rounded-lg border border-line bg-raised p-1.5 shadow-pop",
            align === "end" ? "right-0" : "left-0",
          )}
        >
          <MenuContext value={{ close: () => setOpen(false) }}>{children}</MenuContext>
        </div>
      ) : null}
    </div>
  );
}

const ITEM =
  "flex w-full items-center gap-2.5 rounded-sm px-2.5 py-2 text-left text-[0.9375rem] text-fg " +
  "hover:bg-[color-mix(in_srgb,var(--text)_6%,transparent)] focus-visible:bg-[color-mix(in_srgb,var(--text)_6%,transparent)]";

export function MenuLink({ href, children, className }: { href: string; children: ReactNode; className?: string }) {
  const ctx = use(MenuContext);
  return (
    <Link href={href} role="menuitem" onClick={() => ctx?.close()} className={cn(ITEM, className)}>
      {children}
    </Link>
  );
}

export function MenuButton({
  onSelect,
  children,
  tone,
  className,
  keepOpen,
}: {
  onSelect?: () => void;
  children: ReactNode;
  tone?: "danger";
  className?: string;
  keepOpen?: boolean;
}) {
  const ctx = use(MenuContext);
  return (
    <button
      type="button"
      role="menuitem"
      onClick={() => {
        onSelect?.();
        if (!keepOpen) ctx?.close();
      }}
      className={cn(ITEM, tone === "danger" && "text-danger", className)}
    >
      {children}
    </button>
  );
}

export function MenuSeparator() {
  return <div role="separator" className="my-1.5 border-t border-line" />;
}

export function MenuLabel({ children }: { children: ReactNode }) {
  return <div className="px-2.5 pb-1 pt-1.5 text-small text-subtle">{children}</div>;
}
