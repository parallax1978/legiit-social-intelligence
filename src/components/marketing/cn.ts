import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

/**
 * `cn` for the public site. Same as `@/lib/ui/cn`, except that tailwind-merge is told the design
 * system's type roles (`text-small`, `text-title`, ...) are font sizes. The shared `cn` does not
 * know them, treats them as text colours, and drops one of `text-small text-muted` — so a muted
 * small label silently renders at body size. Remove this file once `@/lib/ui/cn` is extended the
 * same way.
 */
const TYPE_ROLES = ["display", "headline", "title", "section", "item", "lead", "body", "small", "label"];

const merge = extendTailwindMerge({ extend: { classGroups: { "font-size": [{ text: TYPE_ROLES }] } } });

/** Join class names; later Tailwind utilities win over earlier conflicting ones. */
export function cn(...inputs: ClassValue[]): string {
  return merge(clsx(inputs));
}
