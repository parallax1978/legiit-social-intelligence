import Link from "next/link";
import type { ReactNode } from "react";
import { ClassLabel } from "@/components/evidence/ClassLabel";
import { PostEvidence } from "@/components/evidence/PostEvidence";
import { ReloadButton } from "@/components/shell/ReloadButton";
import { Notice, Skeleton, SkeletonText } from "@/components/ui/Basics";
import { ButtonLink } from "@/components/ui/Button";
import type { Finding } from "@/lib/feed/types";
import { compact, dateTimeUTC, multiple, percent } from "@/lib/format";
import type { EvidenceItem } from "@/lib/research/types";
import { cn } from "@/lib/ui/cn";
import { CallToAction } from "./CallToAction";
import { loadHomeContent } from "./data";
import { MomentumFinding } from "./Findings";
import { Band } from "./MarketingShell";
import { PlatformList } from "./platforms";

/**
 * The home page, top to bottom: the promise and its one action, real examples from the library
 * (or what customers will see, when it has none yet), how it works, why the evidence holds up,
 * the platforms, and a closing call to action. Every number shown comes from the library as
 * measured; nothing here is illustrative.
 */

/* ------------------------------------------------------------------------------------------------
 * Promise
 * ---------------------------------------------------------------------------------------------- */

export function HomeHero() {
  return (
    <Band labelledBy="home-title" className="pb-14 pt-14 sm:pb-20 sm:pt-24">
      <div className="max-w-3xl">
        <p className="text-small font-semibold text-accent">Social media research, with the evidence shown</p>
        <h1 id="home-title" className="mt-4 text-headline text-fg sm:text-display">
          See what is genuinely working on social media, and the posts that prove it.
        </h1>
        <p className="mt-6 max-w-2xl text-lead text-muted">
          We find the posts in your subject that did far better than their creator&rsquo;s usual results, measure them, and tell you which
          ideas, hooks and formats are behind them. Every claim links to the posts it rests on.
        </p>
        <div className="mt-9 flex flex-wrap items-center gap-x-6 gap-y-4">
          <ButtonLink href="/signup" variant="primary" size="lg">
            Create free account
          </ButtonLink>
          <Link href="#how-it-works" className="text-[0.9375rem] font-medium text-muted underline-offset-4 hover:text-fg hover:underline">
            See how it works
          </Link>
        </div>
      </div>
    </Band>
  );
}

/* ------------------------------------------------------------------------------------------------
 * Examples from the library
 * ---------------------------------------------------------------------------------------------- */

function ExamplesFrame({ children, description }: { children: ReactNode; description: ReactNode }) {
  return (
    <Band labelledBy="examples-title" className="border-t border-line py-14 sm:py-20">
      <div className="max-w-2xl">
        <h2 id="examples-title" className="text-title text-fg">
          From the library
        </h2>
        <p className="mt-2 text-lead text-muted">{description}</p>
      </div>
      {children}
    </Band>
  );
}

const EXAMPLES_INTRO = "Real posts we found and measured on public subjects. The numbers are what we observed, compared with each creator's own usual results.";

/** The examples band. Reads the library (cached); render it inside <Suspense> with `HomeExamplesSkeleton`. */
export async function HomeExamples() {
  const content = await loadHomeContent();
  if (content.status === "unavailable") {
    return (
      <ExamplesFrame description="What you will see here: real posts we found and measured, compared with each creator's own usual results.">
        <Notice
          className="mt-8"
          title="We could not load the latest examples just now."
          action={<ReloadButton label="Reload" />}
        >
          The rest of this page works as normal. Reload in a moment to see them.
        </Notice>
        <WhatYouWillSee />
      </ExamplesFrame>
    );
  }

  const featured = pickFeatured(content.examples);
  const others = content.examples.filter((f) => f.id !== featured?.id).slice(0, 4);
  if (!featured && !content.emerging) {
    return (
      <ExamplesFrame description="The library is still being filled. Here is what you will see once it has examples to show.">
        <WhatYouWillSee />
      </ExamplesFrame>
    );
  }

  return (
    <ExamplesFrame description={EXAMPLES_INTRO}>
      {featured ? <FeaturedExample finding={featured} /> : null}
      {content.emerging ? (
        <div className="mt-14 sm:mt-16">
          <h3 className="text-section text-fg">An emerging subject, with what it rests on</h3>
          <p className="mt-1 max-w-2xl text-muted">
            An early signal, not proof: a subject we are seeing gain ground across several creators. We show the posts so you can judge it yourself.
          </p>
          <div className="mt-6">
            <MomentumFinding finding={content.emerging} />
          </div>
          <TopicLink finding={content.emerging} className="mt-5" />
        </div>
      ) : null}
      {others.length > 0 ? (
        <div className="mt-14 sm:mt-16">
          <h3 className="text-section text-fg">More standout posts we measured</h3>
          <ul className="mt-6 grid gap-4 lg:grid-cols-2">
            {others.map((f) => {
              const post = f.body.evidence[0];
              if (!post) return null;
              return (
                <li key={f.id} className="flex min-w-0 flex-col gap-2">
                  <p className="text-small font-medium text-fg">{f.title}</p>
                  <PostEvidence item={post} variant="compact" className="flex-1" />
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </ExamplesFrame>
  );
}

/** A breakout when there is one; otherwise the strongest example the library gave. */
function pickFeatured(examples: readonly Finding[]): Finding | null {
  const usable = examples.filter((f) => f.body.evidence.length > 0);
  return usable.find((f) => f.body.evidence[0]?.classification === "verified_outlier") ?? usable[0] ?? null;
}

function TopicLink({ finding, className }: { finding: Finding; className?: string }) {
  if (!finding.topic) return null;
  return (
    <p className={cn("text-small", className)}>
      <Link href={`/topics/${finding.topic.slug}`} className="font-medium text-accent underline-offset-4 hover:underline">
        See everything we found on {finding.topic.name}
      </Link>
    </p>
  );
}

/** The headline numbers of one post: what it got, what its creator usually gets, and the comparison. */
function measuredFigures(post: EvidenceItem): { label: string; value: string; hint: string }[] {
  const f = post.facts;
  const figures: { label: string; value: string; hint: string }[] = [
    {
      label: "Views when we measured it",
      value: compact(post.metrics.views),
      hint: post.metrics.views === null ? "Not reported for this post" : post.observed_at ? `As observed on ${dateTimeUTC(post.observed_at)}` : "As we observed it",
    },
    {
      label: "This creator's usual",
      value: f.baseline_median_views === null ? "Not established" : `${compact(f.baseline_median_views)} views`,
      hint:
        f.baseline_median_views === null || f.baseline_sample === null
          ? "We have not measured enough of their recent posts to compare"
          : `Median of ${f.baseline_sample} of their recent posts`,
    },
  ];
  if (f.outlier_ratio !== null) {
    figures.push({
      label: "Compared with their usual",
      value: multiple(f.outlier_ratio),
      hint: post.flags.still_growing ? "The post is still young, so this can still rise" : "Views divided by their usual",
    });
  } else if (f.niche_percentile !== null) {
    figures.push({
      label: "Compared with the subject",
      value: `Above ${percent(f.niche_percentile, 0)}`,
      hint: "More reach than about this share of the posts we have measured on this subject",
    });
  }
  return figures;
}

function FeaturedExample({ finding }: { finding: Finding }) {
  const post = finding.body.evidence[0];
  if (!post) return null;
  const figures = measuredFigures(post);
  const takeaway = finding.body.kind === "standout_post" ? finding.body.takeaway : "";
  return (
    <article aria-labelledby="featured-title" className="mt-10 grid gap-8 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] lg:gap-14">
      <div className="min-w-0">
        <ClassLabel classification={post.classification} withHelp />
        <h3 id="featured-title" className="mt-3 text-section text-fg">
          {finding.title}
        </h3>
        <dl className="mt-7 flex flex-col divide-y divide-line border-y border-line">
          {figures.map((fig) => (
            <div key={fig.label} className="py-4">
              <dt className="text-small text-muted">{fig.label}</dt>
              <dd
                className={cn(
                  "nums mt-1 text-[1.75rem] font-semibold leading-9 tracking-[-0.02em]",
                  fig.label === "Compared with their usual" && post.classification === "verified_outlier" ? "text-brand-gradient" : "text-fg",
                )}
              >
                {fig.value}
              </dd>
              <dd className="mt-0.5 text-small text-subtle">{fig.hint}</dd>
            </div>
          ))}
        </dl>
        {takeaway ? (
          <div className="mt-6 border-l-2 border-line pl-3.5">
            <p className="text-[0.75rem] font-medium text-subtle">Our interpretation</p>
            <p className="mt-0.5 text-[0.9375rem] text-muted">{takeaway}</p>
          </div>
        ) : null}
        <TopicLink finding={finding} className="mt-6" />
      </div>
      <PostEvidence item={post} className="min-w-0 self-start" />
    </article>
  );
}

/** What customers will see, described without any example. Shown when the library has none to show. */
function WhatYouWillSee() {
  const items: { title: string; body: string }[] = [
    {
      title: "Breakouts, with their numbers",
      body: "A post that did far better than its creator's usual results: the views we measured, the creator's usual, how many times higher it went, and a link to the original post.",
    },
    {
      title: "Emerging subjects, with the posts behind them",
      body: "Subjects starting to gain ground across several creators, labelled as early signals until the numbers prove them, with every post they rest on.",
    },
    {
      title: "Ideas worth making, grounded in evidence",
      body: "Hooks, angles and formats that keep working in your subject, each tied to the posts it came from, so you can make something original rather than copy.",
    },
  ];
  return (
    <ol className="mt-10 grid gap-x-10 gap-y-8 border-t border-line pt-8 md:grid-cols-3">
      {items.map((item, i) => (
        <li key={item.title} className="min-w-0">
          <p className="nums text-small font-semibold text-subtle">{String(i + 1).padStart(2, "0")}</p>
          <h3 className="mt-2 text-item text-fg">{item.title}</h3>
          <p className="mt-1.5 text-[0.9375rem] leading-6 text-muted">{item.body}</p>
        </li>
      ))}
    </ol>
  );
}

/** The examples band while the library is read: the same frame and the shape of the featured example. */
export function HomeExamplesSkeleton() {
  return (
    <Band labelledBy="examples-title" className="border-t border-line py-14 sm:py-20">
      <div className="max-w-2xl">
        <h2 id="examples-title" className="text-title text-fg">
          From the library
        </h2>
        <p className="mt-2 text-lead text-muted">{EXAMPLES_INTRO}</p>
      </div>
      <div aria-hidden="true" className="mt-10 grid gap-8 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] lg:gap-14">
        <div>
          <Skeleton className="h-4 w-24" />
          <SkeletonText lines={2} className="mt-4" />
          <div className="mt-7 flex flex-col divide-y divide-line border-y border-line">
            {[0, 1, 2].map((i) => (
              <div key={i} className="py-4">
                <Skeleton className="h-3.5 w-32" />
                <Skeleton className="mt-2 h-8 w-28" />
              </div>
            ))}
          </div>
        </div>
        <div className="rounded-lg border border-line bg-surface p-6">
          <Skeleton className="h-4 w-40" />
          <div className="mt-5 flex items-center gap-3">
            <Skeleton className="size-10 rounded-full" />
            <SkeletonText lines={2} className="flex-1" />
          </div>
          <SkeletonText lines={4} className="mt-5" />
          <Skeleton className="mt-5 h-5 w-64" />
        </div>
      </div>
      <p className="sr-only" role="status">
        Loading examples
      </p>
    </Band>
  );
}

/* ------------------------------------------------------------------------------------------------
 * How it works, and why the evidence holds up
 * ---------------------------------------------------------------------------------------------- */

const STEPS: { title: string; body: string }[] = [
  {
    title: "Tell us what you create",
    body: "Describe your subject and your audience in a sentence, or ask a question such as “Which hooks are working for B2B founders on X right now?”",
  },
  {
    title: "We search and measure",
    body: "We search public posts on X, measure each one we find, and compare it with that creator's own usual results. Posts that only look big because the account is big do not count as breakouts.",
  },
  {
    title: "You get the evidence and the ideas",
    body: "A plain answer, the patterns behind the posts that broke out, emerging subjects, and original ideas for your next posts, each linked to the posts it rests on.",
  },
];

export function HowItWorks() {
  return (
    <Band id="how-it-works" labelledBy="how-title" className="scroll-mt-20 border-t border-line py-14 sm:py-20">
      <h2 id="how-title" className="text-title text-fg">
        How it works
      </h2>
      <ol className="mt-10 grid gap-x-10 gap-y-10 md:grid-cols-3">
        {STEPS.map((step, i) => (
          <li key={step.title} className="min-w-0 border-t border-line-strong pt-5">
            <p className="nums text-small font-semibold text-accent">Step {i + 1}</p>
            <h3 className="mt-2 text-item text-fg">{step.title}</h3>
            <p className="mt-2 text-[0.9375rem] leading-6 text-muted">{step.body}</p>
          </li>
        ))}
      </ol>
    </Band>
  );
}

const TRUST: { title: string; body: string }[] = [
  {
    title: "Measured numbers, not impressions",
    body: "Views, likes, replies and reposts are what we observed on the post, with the time we observed them. When a number was not reported, we say so instead of guessing.",
  },
  {
    title: "Compared with each creator's own usual results",
    body: "A post counts as a breakout only when it did far better than the median of that creator's recent posts. Big accounts getting their normal reach are not breakouts.",
  },
  {
    title: "Sources linked, every time",
    body: "Every claim points to the posts behind it, with the author's handle and a link to the original on X. What we observed is kept apart from what we interpret.",
  },
  {
    title: "Early signals are labelled as early",
    body: "When something is only starting to show up, we call it an emerging signal, not a trend. Searches return samples, so we say what we found, not what exists.",
  },
];

export function WhyTrust() {
  return (
    <Band labelledBy="trust-title" className="border-t border-line py-14 sm:py-20">
      <div className="grid gap-10 lg:grid-cols-[minmax(0,4fr)_minmax(0,8fr)] lg:gap-16">
        <div>
          <h2 id="trust-title" className="text-title text-fg">
            Why you can trust the evidence
          </h2>
          <p className="mt-3 text-lead text-muted">Big numbers alone prove nothing. Here is what we check before we call a post a breakout.</p>
        </div>
        <dl className="grid gap-x-10 gap-y-8 sm:grid-cols-2">
          {TRUST.map((t) => (
            <div key={t.title} className="min-w-0">
              <dt className="text-item text-fg">{t.title}</dt>
              <dd className="mt-1.5 text-[0.9375rem] leading-6 text-muted">{t.body}</dd>
            </div>
          ))}
        </dl>
      </div>
    </Band>
  );
}

export function PlatformsBand() {
  return (
    <Band labelledBy="platforms-title" className="border-t border-line py-14 sm:py-20">
      <div className="grid gap-10 lg:grid-cols-[minmax(0,4fr)_minmax(0,8fr)] lg:gap-16">
        <div>
          <h2 id="platforms-title" className="text-title text-fg">
            Platforms
          </h2>
          <p className="mt-3 text-lead text-muted">We start with X, where we can measure posts properly. Other platforms are in development.</p>
          <p className="mt-4 text-small">
            <Link href="/platforms" className="font-medium text-accent underline-offset-4 hover:underline">
              More about platforms
            </Link>
          </p>
        </div>
        <PlatformList />
      </div>
    </Band>
  );
}

export function HomeClosing() {
  return (
    <CallToAction
      title="Find out what is working in your subject"
      body="Create a free account, tell us what you create, and get your first research with the evidence behind every claim."
    />
  );
}
