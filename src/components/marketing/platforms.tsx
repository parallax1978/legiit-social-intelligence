import { Tag } from "@/components/ui/Basics";
import { cn } from "@/lib/ui/cn";

/**
 * The platforms Legiit Intelligence reads. X is the only live one; the others are shown as
 * "In development" wherever platforms are listed, and nothing about them is claimed beyond that.
 */
export type PlatformEntry = { key: string; name: string; live: boolean; note: string };

export const PLATFORMS: readonly PlatformEntry[] = [
  {
    key: "x",
    name: "X",
    live: true,
    note: "Live. We search public posts on X, measure them and compare each one with its creator's usual results.",
  },
  { key: "instagram", name: "Instagram", live: false, note: "In development. We do not read Instagram yet." },
  { key: "tiktok", name: "TikTok", live: false, note: "In development. We do not read TikTok yet." },
  { key: "youtube", name: "YouTube", live: false, note: "In development. We do not read YouTube yet." },
  { key: "facebook", name: "Facebook", live: false, note: "In development. We do not read Facebook yet." },
];

export function PlatformStatus({ live, className }: { live: boolean; className?: string }) {
  return live ? (
    <Tag tone="positive" className={className}>
      Live
    </Tag>
  ) : (
    <Tag className={className}>In development</Tag>
  );
}

/** The platform list as a quiet ruled table: name, status and one line each. */
export function PlatformList({ className, withNotes = true }: { className?: string; withNotes?: boolean }) {
  return (
    <ul className={cn("divide-y divide-line border-y border-line", className)}>
      {PLATFORMS.map((p) => (
        <li key={p.key} className="flex flex-wrap items-center justify-between gap-x-6 gap-y-1.5 py-4">
          <div className="flex min-w-0 items-center gap-3">
            <span className={cn("text-item", p.live ? "text-fg" : "text-muted")}>{p.name}</span>
            <PlatformStatus live={p.live} />
          </div>
          {withNotes ? <p className="text-small text-muted sm:max-w-md sm:text-right">{p.note}</p> : null}
        </li>
      ))}
    </ul>
  );
}
