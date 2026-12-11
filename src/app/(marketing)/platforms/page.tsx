import type { Metadata } from "next";
import { CallToAction } from "@/components/marketing/CallToAction";
import { Band, PageIntro } from "@/components/marketing/MarketingShell";
import { PLATFORMS, PlatformStatus } from "@/components/marketing/platforms";

export const metadata: Metadata = {
  title: "Platforms",
  description: "Legiit Intelligence researches public posts on X today. Instagram, TikTok, YouTube and Facebook are in development.",
  alternates: { canonical: "/platforms" },
};

const ON_X: { title: string; body: string }[] = [
  {
    title: "We search public posts",
    body: "We look for posts on your subject among public posts on X. A search returns a sample, never every post, so we always say what we found rather than what exists.",
  },
  {
    title: "We measure each one",
    body: "Views, likes, replies, reposts, quotes and bookmarks, with the time we observed them. Promising posts are checked again later, so you can see whether they kept growing.",
  },
  {
    title: "We compare it with its creator's usual",
    body: "Each post is set against the median of its creator's recent posts. That is how we tell a genuine breakout from a large account getting its normal reach.",
  },
  {
    title: "We link back to the original",
    body: "Every post we show carries its author's handle and a link to the post on X, so you can always check it yourself.",
  },
];

export default function PlatformsPage() {
  const others = PLATFORMS.filter((p) => !p.live);
  return (
    <>
      <PageIntro kicker="Platforms" title="X today. More platforms when we can measure them properly.">
        Legiit Intelligence works with public posts on X. We add a platform only when we can measure its posts as carefully as we do on X.
      </PageIntro>

      <Band labelledBy="x-title" className="border-t border-line py-12 sm:py-16">
        <div className="grid gap-10 lg:grid-cols-[minmax(0,4fr)_minmax(0,8fr)] lg:gap-16">
          <div>
            <div className="flex items-center gap-3">
              <h2 id="x-title" className="text-title text-fg">
                X
              </h2>
              <PlatformStatus live />
            </div>
            <p className="mt-3 text-lead text-muted">What we do with public posts on X.</p>
          </div>
          <ol className="grid gap-x-10 gap-y-8 sm:grid-cols-2">
            {ON_X.map((step) => (
              <li key={step.title} className="min-w-0 border-t border-line-strong pt-4">
                <h3 className="text-item text-fg">{step.title}</h3>
                <p className="mt-1.5 text-[0.9375rem] leading-6 text-muted">{step.body}</p>
              </li>
            ))}
          </ol>
        </div>
      </Band>

      <Band labelledBy="dev-title" className="border-t border-line py-12 sm:py-16">
        <div className="grid gap-10 lg:grid-cols-[minmax(0,4fr)_minmax(0,8fr)] lg:gap-16">
          <div>
            <h2 id="dev-title" className="text-title text-fg">
              In development
            </h2>
            <p className="mt-3 text-lead text-muted">
              We do not read these platforms yet, and nothing in Legiit Intelligence claims otherwise. They will appear here when they are ready.
            </p>
          </div>
          <ul className="divide-y divide-line border-y border-line">
            {others.map((p) => (
              <li key={p.key} className="flex flex-wrap items-center justify-between gap-x-6 gap-y-1.5 py-4">
                <span className="text-item text-muted">{p.name}</span>
                <PlatformStatus live={false} />
              </li>
            ))}
          </ul>
        </div>
        <p className="mt-10 max-w-reading text-small text-muted">
          You can already ask for drafts written for other platforms, such as LinkedIn or Instagram. The research and evidence behind those drafts still
          come from posts on X.
        </p>
      </Band>

      <CallToAction title="Start with what is working on X" body="Create a free account and get research on your subject, with the posts behind every claim." />
    </>
  );
}
