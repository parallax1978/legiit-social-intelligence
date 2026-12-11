"use client";

import { Children, useEffect, useRef, useState, type ReactNode } from "react";
import { clsx as cn } from "clsx";

/**
 * Shows the first few items of a list and the rest on request. The rest are rendered (hidden), so
 * opening the list is instant, and following a link to one of them (from the briefing, say) opens
 * the list and scrolls to it.
 */
export function ShowMore({ initial, noun, children, className }: { initial: number; noun: string; children: ReactNode; className?: string }) {
  const items = Children.toArray(children);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const extra = items.length - initial;

  useEffect(() => {
    if (extra <= 0) return;
    let frame = 0;
    const reveal = () => {
      const id = decodeURIComponent(window.location.hash.slice(1));
      if (!id || !ref.current) return;
      const target = document.getElementById(id);
      if (!target || !ref.current.contains(target) || !target.closest("[hidden]")) return;
      setOpen(true);
      frame = requestAnimationFrame(() => target.scrollIntoView({ block: "start", behavior: "smooth" }));
    };
    const initialFrame = requestAnimationFrame(reveal);
    window.addEventListener("hashchange", reveal);
    return () => {
      cancelAnimationFrame(initialFrame);
      cancelAnimationFrame(frame);
      window.removeEventListener("hashchange", reveal);
    };
  }, [extra]);

  return (
    <div ref={ref} className={cn("space-y-4", className)}>
      {items.map((item, i) => (
        <div key={i} hidden={!open && i >= initial}>
          {item}
        </div>
      ))}
      {extra > 0 ? (
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="inline-flex h-9 items-center rounded-md px-3 text-small font-medium text-accent hover:bg-accent-soft"
        >
          {open ? `Show fewer ${noun}` : `Show ${extra} more ${noun}`}
        </button>
      ) : null}
    </div>
  );
}
