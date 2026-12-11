import type { Metadata } from "next";
import Link from "next/link";
import { notFound, permanentRedirect } from "next/navigation";
import { Suspense, type ReactNode } from "react";
import { PostEvidence } from "@/components/evidence/PostEvidence";
import { CallToAction } from "@/components/marketing/CallToAction";
import { isTopicSlug, loadPublicTopic, prebuiltTopicSlugs } from "@/components/marketing/data";
import { FindingView } from "@/components/marketing/Findings";
import { Band } from "@/components/marketing/MarketingShell";
import { ReloadButton } from "@/components/shell/ReloadButton";
import { EmptyState, ErrorState, Skeleton, SkeletonText } from "@/components/ui/Basics";
import { ButtonLink } from "@/components/ui/Button";
import type { Finding } from "@/lib/feed/types";
import type { PublicTopicPage } from "@/lib/feed/public";
import { dateUTC, plural } from "@/lib/format";

const PLACEHOLDER = "__placeholder__";

/** Public topics listed in the directory's first page are prerendered; others render on first visit and are then kept. */
export async function generateStaticParams(): Promise<{ slug: string }[]> {
  const slugs = await prebuiltTopicSlugs();
  return slugs.length > 0 ? slugs.map((slug) => ({ slug })) : [{ slug: PLACEHOLDER }];
}

export async function generateMetadata({ params }: PageProps<"/topics/[slug]">): Promise<Metadata> {
  const { slug } = await params;
  const content = slug === PLACEHOLDER || !isTopicSlug(slug) ? ({ status: "missing" } as const) : await loadPublicTopic(slug);
  if (content.status === "ok") {
    const { topic } = content.page;
    return {
      title: `${topic.name}: what is working on X`,
      description:
        topic.description ??
        `Standout posts, emerging subjects, what keeps working and ideas worth making on ${topic.name}, with the measured posts behind every claim.`,
      alternates: { canonical: `/topics/${topic.slug}` },
    };
  }
  if (content.status === "unavailable") return { title: "Topic", robots: { index: false, follow: true } };
  return { title: "Topic not found", robots: { index: false, follow: true } };
}

export default function TopicPage({ params }: PageProps<"/topics/[slug]">) {
  return (
    <Suspense fallback={<TopicSkeleton />}>
      <TopicContent params={params} />
    </Suspense>
  );
}

async function TopicContent({ params }: Pick<PageProps<"/topics/[slug]">, "params">) {
  const { slug } = await params;
  if (slug === PLACEHOLDER) notFound();
  const content = await loadPublicTopic(slug);
  if (content.status === "missing") notFound();
  if (content.status === "unavailable") {
    return (
      <Band className="py-16">
        <ErrorState title="We could not load this topic just now" action={<ReloadButton />}>
          This is usually brief. Try again in a moment, or browse the other topics.
        </ErrorState>
      </Band>
    );
  }
  // A topic merged into another answers with the other one: send visitors to its address.
  if (content.page.topic.slug !== slug) permanentRedirect(`/topics/${content.page.topic.slug}`);
  return <TopicView page={content.page} />;
}

/* ------------------------------------------------------------------------------------------------
 * The page
 * ---------------------------------------------------------------------------------------------- */

type GroupKey = keyof PublicTopicPage["findings"];

const GROUPS: { key: GroupKey; id: string; title: string; description: string }[] = [
  {
    key: "standouts",
    id: "standouts",
    title: "Standout posts",
    description: "Posts that did far better than their creator's usual results, or reached far more people than most posts we measured on this subject.",
  },
  {
    key: "momentum",
    id: "momentum",
    title: "Emerging subjects and trends",
    description: "What is gaining ground. Early signals are labelled as such until the numbers prove them.",
  },
  {
    key: "patterns",
    id: "patterns",
    title: "What keeps working",
    description: "What we saw across the posts that did well, kept apart from our interpretation of why.",
  },
  {
    key: "voices",
    id: "audience",
    title: "From the audience",
    description: "What people in this subject are asking, wanting and pushing back on, in their own words.",
  },
  {
    key: "opportunities",
    id: "ideas",
    title: "Ideas worth making",
    description: "Original angles grounded in the evidence above. Make them your own rather than copying the posts.",
  },
  {
    key: "creators",
    id: "creators",
    title: "Creators to watch",
    description: "Accounts whose recent posts often do better than their usual results.",
  },
];

function TopicView({ page }: { page: PublicTopicPage }) {
  const { topic, findings, stats } = page;
  const groups = GROUPS.filter((g) => findings[g.key].length > 0);
  const shownPosts = new Set(findings.standouts.flatMap((f: Finding) => f.body.evidence.map((e) => e.post_id)));
  const examples = page.examples.filter((e) => !shownPosts.has(e.post_id));
  const nothing = groups.length === 0 && examples.length === 0;
  const contents = [...groups.map((g) => ({ id: g.id, title: g.title })), ...(examples.length > 0 ? [{ id: "examples", title: "More examples" }] : [])];

  return (
    <>
      <header className="page-x mx-auto w-full max-w-page pb-10 pt-12 sm:pb-12 sm:pt-16">
        <p className="text-small font-semibold text-accent">
          <Link href="/topics" className="underline-offset-4 hover:underline">
            Topics
          </Link>
        </p>
        <h1 className="mt-3 max-w-3xl text-title text-fg sm:text-headline [overflow-wrap:anywhere]">{topic.name}</h1>
        {topic.description ? <p className="mt-4 max-w-2xl text-lead text-muted">{topic.description}</p> : null}
        <dl className="mt-6 flex flex-wrap gap-x-10 gap-y-3 text-small">
          <StatLine label="Posts we measured on this subject" value={stats.postsMeasured.toLocaleString("en-US")} />
          {stats.creators !== null ? <StatLine label="Creators behind them" value={stats.creators.toLocaleString("en-US")} /> : null}
          <StatLine label="Last updated" value={stats.updatedAt ? dateUTC(stats.updatedAt) : "—"} />
        </dl>
        <p className="mt-4 max-w-2xl text-small text-subtle">
          Searches return samples, not every post. These are the posts we found and measured, compared with each creator&rsquo;s usual results.
        </p>
        {contents.length > 1 ? (
          <nav aria-label="On this page" className="mt-8 flex flex-wrap gap-2">
            {contents.map((c) => (
              <a
                key={c.id}
                href={`#${c.id}`}
                className="inline-flex h-9 items-center rounded-md border border-line px-3 text-small font-medium text-muted hover:border-line-strong hover:text-fg"
              >
                {c.title}
              </a>
            ))}
          </nav>
        ) : null}
      </header>

      {nothing ? (
        <Band className="border-t border-line py-14">
          <EmptyState
            title="Nothing strong enough to show yet"
            action={
              <ButtonLink href="/signup" variant="primary">
                Create free account
              </ButtonLink>
            }
          >
            We only show findings with measured evidence behind them. When we have some on {topic.name}, they will appear here.
          </EmptyState>
        </Band>
      ) : null}

      {groups.map((g) => (
        <TopicSection key={g.key} id={g.id} title={g.title} description={g.description}>
          <div className="flex flex-col gap-10">
            {findings[g.key].map((f) => (
              <FindingView key={f.id} finding={f} />
            ))}
          </div>
        </TopicSection>
      ))}

      {examples.length > 0 ? (
        <TopicSection
          id="examples"
          title="More examples"
          description={`Other posts on ${topic.name} from the last 30 days that did well, as we measured them.`}
        >
          <ul className="grid gap-4 lg:grid-cols-2">
            {examples.map((e) => (
              <li key={e.post_id} className="min-w-0">
                <PostEvidence item={e} variant="compact" className="h-full" />
              </li>
            ))}
          </ul>
        </TopicSection>
      ) : null}

      {page.related.length > 0 ? (
        <Band labelledBy="related-title" className="border-t border-line py-12">
          <h2 id="related-title" className="text-section text-fg">
            Related topics
          </h2>
          <ul className="mt-5 flex flex-wrap gap-2">
            {page.related.map((r) => (
              <li key={r.id}>
                <Link
                  href={`/topics/${r.slug}`}
                  className="inline-flex min-h-10 items-center rounded-md border border-line px-3.5 text-[0.9375rem] font-medium text-fg hover:border-line-strong hover:bg-sunken"
                >
                  {r.name}
                </Link>
              </li>
            ))}
          </ul>
        </Band>
      ) : null}

      <CallToAction
        title="Get findings like these on your own subjects"
        body={`Follow ${topic.name} or any subject you choose, and see what is genuinely working, with the posts behind every claim.`}
      />
    </>
  );
}

function StatLine({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-muted">{label}</dt>
      <dd className="nums mt-0.5 text-[1.0625rem] font-semibold text-fg" title={value === "—" ? "Not reported" : undefined}>
        {value}
      </dd>
    </div>
  );
}

function TopicSection({ id, title, description, children }: { id: string; title: string; description: string; children: ReactNode }) {
  return (
    <Band id={id} labelledBy={`${id}-title`} className="scroll-mt-20 border-t border-line py-12 sm:py-16">
      <div className="grid gap-8 lg:grid-cols-[minmax(0,3fr)_minmax(0,9fr)] lg:gap-14">
        <div className="lg:sticky lg:top-24 lg:self-start">
          <h2 id={`${id}-title`} className="text-section text-fg">
            {title}
          </h2>
          <p className="mt-2 text-[0.9375rem] text-muted">{description}</p>
        </div>
        <div className="min-w-0">{children}</div>
      </div>
    </Band>
  );
}

function TopicSkeleton() {
  return (
    <div aria-busy="true">
      <div className="page-x mx-auto w-full max-w-page pb-10 pt-12 sm:pt-16">
        <Skeleton className="h-4 w-16" />
        <Skeleton className="mt-4 h-10 w-full max-w-md" />
        <SkeletonText lines={2} className="mt-5 max-w-2xl" />
        <div className="mt-6 flex gap-10">
          <Skeleton className="h-10 w-36" />
          <Skeleton className="h-10 w-28" />
          <Skeleton className="h-10 w-28" />
        </div>
      </div>
      <div className="page-x mx-auto w-full max-w-page border-t border-line py-12">
        <div className="grid gap-8 lg:grid-cols-[minmax(0,3fr)_minmax(0,9fr)] lg:gap-14">
          <div>
            <Skeleton className="h-6 w-40" />
            <SkeletonText lines={2} className="mt-3" />
          </div>
          <div className="rounded-lg border border-line p-6">
            <Skeleton className="h-4 w-48" />
            <SkeletonText lines={4} className="mt-5" />
          </div>
        </div>
      </div>
      <p className="sr-only" role="status">
        Loading topic
      </p>
    </div>
  );
}
