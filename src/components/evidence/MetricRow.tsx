import { compact } from "@/lib/format";
import { cn } from "@/lib/ui/cn";

type MetricsLike = {
  views: number | null;
  likes: number | null;
  replies: number | null;
  reposts: number | null;
  quotes?: number | null;
  bookmarks: number | null;
};

const ORDER: { key: keyof MetricsLike; one: string; many: string }[] = [
  { key: "views", one: "view", many: "views" },
  { key: "likes", one: "like", many: "likes" },
  { key: "replies", one: "reply", many: "replies" },
  { key: "reposts", one: "repost", many: "reposts" },
  { key: "bookmarks", one: "bookmark", many: "bookmarks" },
];

/**
 * A post's public numbers exactly as measured. A number that was not reported is shown as "—",
 * never as zero.
 */
export function MetricRow({ metrics, size = "md", className }: { metrics: MetricsLike; size?: "sm" | "md"; className?: string }) {
  // The small form keeps views (even when unknown, because its absence matters) and whatever else was reported.
  const shown = size === "sm" ? ORDER.filter(({ key }) => key === "views" || (metrics[key] ?? null) !== null) : ORDER;
  return (
    <dl className={cn("flex flex-wrap items-baseline", size === "sm" ? "gap-x-4 gap-y-1" : "gap-x-6 gap-y-1.5", className)}>
      {shown.map(({ key, one, many }) => {
        const value = metrics[key] ?? null;
        const unknown = value === null;
        return (
          <div key={key} className="flex items-baseline gap-1.5" title={unknown ? "Not reported" : undefined}>
            <dd
              className={cn(
                "nums font-semibold tracking-[-0.01em]",
                size === "sm" ? "text-small" : "text-[0.9375rem]",
                unknown ? "text-subtle" : "text-fg",
              )}
            >
              {compact(value)}
              {unknown ? <span className="sr-only"> not reported</span> : null}
            </dd>
            <dt className={cn("text-muted", size === "sm" ? "text-[0.75rem]" : "text-small")}>{value === 1 ? one : many}</dt>
          </div>
        );
      })}
    </dl>
  );
}
