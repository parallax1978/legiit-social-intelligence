"use client";

import { useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { cn } from "@/lib/ui/cn";
import { dateTimeUTC, timeAgo } from "@/lib/format";

/** Copies text to the clipboard and confirms it briefly. */
export function CopyButton({ value, label = "Copy", copiedLabel = "Copied", className }: { value: string; label?: string; copiedLabel?: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);
  return (
    <button
      type="button"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setCopied(true);
          if (timer.current) clearTimeout(timer.current);
          timer.current = setTimeout(() => setCopied(false), 1800);
        } catch {
          setCopied(false);
        }
      }}
      className={cn(
        "inline-flex h-8 items-center gap-1.5 rounded-md border border-line-strong bg-surface px-3 text-small font-medium text-fg shadow-xs hover:bg-sunken",
        className,
      )}
    >
      <span aria-live="polite">{copied ? copiedLabel : label}</span>
    </button>
  );
}

/**
 * A moment in time shown relative to now ("3 hours ago") with the exact time on hover.
 * The server renders the exact UTC time; the browser swaps in the relative form after hydration,
 * so the two never disagree.
 */
export function TimeAgo({ value, prefix, className }: { value: string | null | undefined; prefix?: string; className?: string }) {
  const minute = useSyncExternalStore(subscribeMinute, currentMinute, () => 0);
  if (!value) return <span className={className}>—</span>;
  const exact = dateTimeUTC(value);
  return (
    <time dateTime={value} title={exact} className={className} suppressHydrationWarning>
      {prefix ? `${prefix} ` : ""}
      {minute > 0 ? timeAgo(value, new Date(minute * 60_000)) : exact}
    </time>
  );
}

/** One shared clock that ticks once a minute for every relative time on the page. */
const minuteListeners = new Set<() => void>();
let minuteTimer: ReturnType<typeof setInterval> | null = null;

function currentMinute(): number {
  return Math.floor(Date.now() / 60_000);
}

function subscribeMinute(fn: () => void): () => void {
  minuteListeners.add(fn);
  if (!minuteTimer) minuteTimer = setInterval(() => minuteListeners.forEach((l) => l()), 30_000);
  return () => {
    minuteListeners.delete(fn);
    if (minuteListeners.size === 0 && minuteTimer) {
      clearInterval(minuteTimer);
      minuteTimer = null;
    }
  };
}

/** A short explanation shown on hover or keyboard focus. */
export function Tooltip({ content, children, className }: { content: ReactNode; children: ReactNode; className?: string }) {
  const id = useId();
  return (
    <span className={cn("group/tt relative inline-flex", className)}>
      <span aria-describedby={id} tabIndex={0} className="inline-flex rounded-xs">
        {children}
      </span>
      <span
        id={id}
        role="tooltip"
        className="pointer-events-none absolute bottom-[calc(100%+0.5rem)] left-1/2 z-50 w-max max-w-64 -translate-x-1/2 rounded-md bg-ink-900 px-2.5 py-1.5 text-left text-[0.75rem] leading-4 text-white opacity-0 shadow-pop transition-opacity duration-150 group-focus-within/tt:opacity-100 group-hover/tt:opacity-100 dark:bg-ink-100 dark:text-ink-900"
      >
        {content}
      </span>
    </span>
  );
}

/** Long text clamped to a few lines with a "Show more" control. */
export function ClampedText({ text, lines = 6, className }: { text: string; lines?: number; className?: string }) {
  const [open, setOpen] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const ref = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      // Only meaningful while clamped; once opened the control stays so it can be closed again.
      if (el.style.display === "-webkit-box") setOverflows(el.scrollHeight > el.clientHeight + 2);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return (
    <div className={className}>
      <p
        ref={ref}
        className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]"
        style={open ? undefined : { display: "-webkit-box", WebkitLineClamp: lines, WebkitBoxOrient: "vertical", overflow: "hidden" }}
      >
        {text}
      </p>
      {overflows || open ? (
        <button type="button" onClick={() => setOpen((v) => !v)} className="mt-1.5 text-small font-medium text-accent hover:underline">
          {open ? "Show less" : "Show more"}
        </button>
      ) : null}
    </div>
  );
}

type Theme = "system" | "light" | "dark";

const themeListeners = new Set<() => void>();

function readTheme(): Theme {
  const m = document.cookie.match(/(?:^|; )theme=([^;]*)/);
  const t = m ? decodeURIComponent(m[1]) : "system";
  return t === "light" || t === "dark" ? t : "system";
}

function writeTheme(t: Theme): void {
  const doc = document;
  doc.cookie = `theme=${t}; path=/; max-age=31536000; samesite=lax`;
  const dark = t === "dark" || (t === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);
  doc.documentElement.classList.toggle("dark", dark);
  themeListeners.forEach((fn) => fn());
}

function subscribeTheme(fn: () => void): () => void {
  themeListeners.add(fn);
  return () => {
    themeListeners.delete(fn);
  };
}

/** Light / dark / system switch. The choice is stored in a cookie and applied before paint on the next load. */
export function ThemeChoice({ onChange }: { onChange?: (theme: Theme) => void }) {
  const theme = useSyncExternalStore<Theme>(subscribeTheme, readTheme, () => "system");
  const options: { key: Theme; label: string }[] = [
    { key: "light", label: "Light" },
    { key: "dark", label: "Dark" },
    { key: "system", label: "Auto" },
  ];
  return (
    <div role="radiogroup" aria-label="Theme" className="inline-flex rounded-md border border-line bg-sunken p-0.5">
      {options.map((o) => (
        <button
          key={o.key}
          type="button"
          role="radio"
          aria-checked={theme === o.key}
          onClick={() => {
            writeTheme(o.key);
            onChange?.(o.key);
          }}
          className={cn(
            "h-7 rounded-sm px-2.5 text-small font-medium transition-colors",
            theme === o.key ? "bg-surface text-fg shadow-xs" : "text-muted hover:text-fg",
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}
