import type { MetadataRoute } from "next";
import { cacheLife, cacheTag } from "next/cache";
import { publicSitemapEntries } from "@/components/marketing/data";
import { describeError } from "@/lib/errors";
import { env } from "@/lib/env";

/**
 * The sitemap: the public pages, plus every topic and creator page the data layers mark public.
 * Kept for hours; when the library cannot be read it lists the fixed pages only and tries again
 * within minutes, rather than publishing an empty list of topics for long.
 */

const STATIC_PAGES: { path: string; changeFrequency: "daily" | "weekly" | "monthly" | "yearly"; priority: number }[] = [
  { path: "/", changeFrequency: "daily", priority: 1 },
  { path: "/topics", changeFrequency: "daily", priority: 0.8 },
  { path: "/platforms", changeFrequency: "monthly", priority: 0.5 },
  { path: "/developers", changeFrequency: "monthly", priority: 0.5 },
  { path: "/privacy", changeFrequency: "yearly", priority: 0.2 },
  { path: "/terms", changeFrequency: "yearly", priority: 0.2 },
  { path: "/removal", changeFrequency: "yearly", priority: 0.2 },
];

function lastModified(value: string | null): Date | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  "use cache";
  cacheTag("public-site", "public-sitemap");
  const site = env.siteUrl();
  const fixed: MetadataRoute.Sitemap = STATIC_PAGES.map((p) => ({ url: `${site}${p.path}`, changeFrequency: p.changeFrequency, priority: p.priority }));
  try {
    const { topics, creators } = await publicSitemapEntries();
    cacheLife("hours");
    return [
      ...fixed,
      ...topics.map((t) => ({
        url: `${site}/topics/${encodeURIComponent(t.slug)}`,
        lastModified: lastModified(t.updatedAt),
        changeFrequency: "daily" as const,
        priority: 0.7,
      })),
      ...creators.map((c) => ({
        url: `${site}/creators/${encodeURIComponent(c.handle)}`,
        lastModified: lastModified(c.updatedAt),
        changeFrequency: "weekly" as const,
        priority: 0.5,
      })),
    ];
  } catch (err) {
    console.error("[public-site] sitemap could not read the library", describeError(err));
    cacheLife("minutes");
    return fixed;
  }
}
