import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

/**
 * The design system's own text sizes (globals.css `--text-*`). Without this, tailwind-merge reads
 * `text-small` as a colour, so `cn("text-small text-muted")` would silently drop the size.
 */
const TEXT_SIZES = ["body", "display", "headline", "item", "label", "lead", "section", "small", "title"];

const twMerge = extendTailwindMerge({ extend: { classGroups: { "font-size": [{ text: TEXT_SIZES }] } } });

/** Join class names; later Tailwind utilities win over earlier conflicting ones. */
export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
