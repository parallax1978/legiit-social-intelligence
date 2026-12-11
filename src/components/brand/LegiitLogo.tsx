import { cn } from "@/lib/ui/cn";

/**
 * The official Legiit logo (vector paths from the Legiit Brand Guideline 2026).
 * The letters follow the surrounding text colour so one component works on light and dark
 * surfaces; the chevron always carries the brand gradient. Never recolour, stretch or add effects.
 */
const CHEVRON = "M 119.148 11.215 L 119.148 25.965 L 135.801 15.422 L 152.453 25.965 L 152.453 11.215 L 135.801 0 Z";

const LETTERS = [
  "M 33.211 55.078 L 13.508 55.078 L 13.508 12.918 L 0 12.918 L 0 68.684 L 42.734 68.684 C 37.543 65.859 34.68 60.945 33.211 55.078",
  "M 54.992 41.426 C 58.355 41.426 61.273 43.402 62.633 46.254 L 47.348 46.254 C 48.707 43.402 51.625 41.426 54.992 41.426 M 72.34 57.113 L 59.352 57.113 C 58.082 57.891 56.586 58.344 54.988 58.344 C 53.387 58.344 51.887 57.895 50.605 57.113 C 49.363 56.352 48.324 55.289 47.609 54.012 L 73.328 54.012 C 73.629 52.684 73.789 51.301 73.789 49.887 C 73.789 39.523 65.355 31.086 54.988 31.086 C 44.629 31.086 36.188 39.523 36.188 49.887 C 36.188 60.25 44.629 68.684 54.988 68.684 C 62.797 68.684 69.504 63.902 72.34 57.113",
  "M 97.875 54.562 C 97.418 54.734 96.945 54.855 96.465 54.949 C 96.039 55.031 95.605 55.047 95.328 55.074 C 92.129 55.098 89.418 53.395 88.367 50.805 C 87.113 47.707 88.215 44.301 91.078 42.449 C 94.32 40.344 98.773 41.125 101.105 44.195 C 103.836 47.793 102.234 52.953 97.875 54.562 M 107.59 36.031 L 114.582 31.09 C 108.488 31.09 101.637 31.066 95.602 31.109 C 93.961 31.129 92.297 31.254 90.688 31.555 C 86.777 32.277 83.34 34.008 80.684 37.031 C 76.863 41.367 75.898 46.492 76.973 52.012 C 78.25 58.539 82.355 62.52 88.641 64.371 C 90.922 65.039 93.266 65.188 95.625 65.254 C 96.898 65.293 98.176 65.508 99.422 65.773 C 100.328 65.969 100.984 66.602 101.32 67.496 C 102.133 69.648 101.156 72.023 98.996 72.824 C 96.387 73.797 93.801 73.672 91.383 72.184 C 89.965 71.316 88.895 70.148 88.184 68.684 L 76.898 68.684 C 76.898 73.184 82.082 80.84 90.16 83.051 C 93.289 83.906 96.477 83.848 99.656 83.441 C 102.633 83.066 105.449 82.219 107.996 80.559 C 114.871 76.09 115.395 65.996 109.301 60.953 C 109.098 60.785 108.898 60.605 108.676 60.414 C 111.855 57.449 113.566 53.816 113.832 49.551 C 114.184 43.895 111.141 38.059 107.59 36.031",
  "M 119.148 68.684 L 132.031 68.684 L 132.031 31.086 L 119.148 31.086 Z M 119.148 68.684",
  "M 139.57 68.684 L 152.453 68.684 L 152.453 31.086 L 139.57 31.086 Z M 139.57 68.684",
  "M 180.672 41.547 L 180.672 31.086 L 171.973 31.086 L 171.973 24.359 L 160.508 16.641 L 160.508 31.086 L 156.891 31.086 L 156.891 41.547 L 160.508 41.547 L 160.508 60.652 C 160.508 65.09 164.105 68.688 168.543 68.688 L 180.672 68.688 L 180.672 58.227 L 174.961 58.227 C 173.309 58.227 171.973 56.887 171.973 55.238 L 171.973 41.547 Z M 180.672 41.547",
];

export function LegiitLogo({ className, title = "Legiit" }: { className?: string; title?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 180.67 83.91"
      role="img"
      aria-label={title}
      className={cn("h-6 w-auto text-[#303030] dark:text-white", className)}
    >
      <defs>
        <linearGradient id="legiit-logo-chevron" gradientUnits="userSpaceOnUse" x1="152.452" y1="0" x2="119.147" y2="0">
          <stop offset="0" stopColor="#CC208E" />
          <stop offset="0.5" stopColor="#9A1AB0" />
          <stop offset="1" stopColor="#6713D2" />
        </linearGradient>
      </defs>
      <path fill="url(#legiit-logo-chevron)" d={CHEVRON} />
      <g fill="currentColor">
        {LETTERS.map((d, i) => (
          <path key={i} d={d} />
        ))}
      </g>
    </svg>
  );
}

/** The product lockup: the Legiit logo followed by the word "Intelligence". */
export function ProductMark({ className, size = "md" }: { className?: string; size?: "sm" | "md" | "lg" }) {
  const logo = size === "lg" ? "h-8" : size === "sm" ? "h-5" : "h-6";
  const word = size === "lg" ? "text-[1.3rem]" : size === "sm" ? "text-[0.875rem]" : "text-[1.0625rem]";
  return (
    <span className={cn("inline-flex items-end gap-2 leading-none", className)}>
      <LegiitLogo className={logo} />
      <span className={cn("pb-[0.16em] font-semibold tracking-[-0.02em] text-fg", word)}>Intelligence</span>
    </span>
  );
}
