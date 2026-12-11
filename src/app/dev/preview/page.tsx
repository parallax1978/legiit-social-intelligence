import { notFound } from "next/navigation";
import type { EvidenceItem } from "@/lib/research/types";
import { PostEvidence, PostQuote } from "@/components/evidence/PostEvidence";
import { EvidenceRefs, Prose } from "@/components/evidence/Prose";
import { AppFrame, Page } from "@/components/shell/Frames";
import { Avatar, Divider, EmptyState, Eyebrow, Notice, SectionHeading, Skeleton, SkeletonText, Sparkline, Stat, Tag } from "@/components/ui/Basics";
import { Button, ButtonLink } from "@/components/ui/Button";
import { Checkbox, Field, Input, Select, Switch, Textarea } from "@/components/ui/Field";
import { ProgressSteps } from "@/components/ui/ProgressSteps";

/**
 * Component preview used while building the interface. Development only: it never exists in a
 * production build, and its sample posts are obviously synthetic.
 */
export default function PreviewPage() {
  if (process.env.NODE_ENV !== "development") notFound();
  const refs = new Set(SAMPLE.map((s) => s.alias));
  return (
    <AppFrame account={<Avatar name="Demo Person" />}>
      <Page title="Component preview" description="Development only. Sample posts on this page are synthetic.">
        <div className="grid gap-12 lg:grid-cols-[minmax(0,1fr)_20rem]">
          <div className="flex min-w-0 flex-col gap-12">
            <section className="flex flex-col gap-5">
              <SectionHeading title="What to know" description="Posts that stood out against their own creator's usual results." action={<ButtonLink href="#" variant="quiet" size="sm">See all</ButtonLink>} />
              <PostEvidence item={SAMPLE[0]} showAlias actions={<><Button variant="quiet" size="sm">Save</Button><Button variant="secondary" size="sm">Create from this</Button></>} />
              <PostEvidence item={SAMPLE[1]} showAlias />
              <div className="grid gap-4 sm:grid-cols-2">
                <PostEvidence item={SAMPLE[2]} variant="compact" />
                <PostEvidence item={SAMPLE[3]} variant="compact" />
              </div>
            </section>

            <Divider />

            <section className="flex flex-col gap-5">
              <SectionHeading title="Report text" />
              <Prose
                knownRefs={refs}
                text={"Step-by-step audits shown as screenshots are what is travelling right now [P1]. The strongest example reached **31× its creator's usual** and came from an account with under five thousand followers.\n\n- Lead with the result, then show the steps [P1, P2]\n- Keep each step to one screenshot\n\nBigger accounts are posting similar walkthroughs, but for them it is a normal result [P2]."}
              />
              <EvidenceRefs refs={["P1", "P2", "P9"]} knownRefs={refs} />
              <PostQuote item={SAMPLE[3]} />
            </section>

            <Divider />

            <section className="grid gap-10 sm:grid-cols-2">
              <div className="flex flex-col gap-5">
                <SectionHeading title="Progress" as="h3" />
                <ProgressSteps
                  steps={[
                    { key: "a", label: "Understanding your question", status: "done", detail: "Looking for technical SEO posts that outperformed their creator's usual, last 14 days" },
                    { key: "b", label: "Checking what we already know", status: "done", detail: "23 relevant posts from earlier research" },
                    { key: "c", label: "Searching X from 3 angles", status: "done", detail: "64 posts found" },
                    { key: "d", label: "Reading 64 posts to check they are really about technical SEO", status: "active", detail: "41 on topic so far, 12 set aside" },
                    { key: "e", label: "Measuring performance", status: "skipped" },
                    { key: "f", label: "Writing your report", status: "skipped" },
                  ]}
                />
              </div>
              <div className="flex flex-col gap-5">
                <SectionHeading title="Form controls" as="h3" />
                <Field label="Email" htmlFor="pv-email" hint="We only use this to sign you in.">
                  <Input id="pv-email" type="email" placeholder="you@company.com" />
                </Field>
                <Field label="Password" htmlFor="pv-pass" error="Use at least 10 characters.">
                  <Input id="pv-pass" type="password" aria-invalid="true" defaultValue="short" />
                </Field>
                <Field label="What do you create, and for whom?" htmlFor="pv-about" optional>
                  <Textarea id="pv-about" placeholder="I run an SEO agency for local businesses…" />
                </Field>
                <Field label="Depth" htmlFor="pv-depth">
                  <Select id="pv-depth" defaultValue="standard">
                    <option value="quick">Quick look</option>
                    <option value="standard">Standard</option>
                    <option value="deep">Deep</option>
                  </Select>
                </Field>
                <Checkbox id="pv-check" label="Email me when research finishes" hint="Only if you have not opened it yet." defaultChecked />
                <Switch id="pv-switch" label="Weekly briefing" hint="A short email every Monday." defaultChecked />
                <div className="flex flex-wrap gap-3">
                  <Button variant="primary">Start research</Button>
                  <Button>Secondary</Button>
                  <Button variant="ghost">Ghost</Button>
                  <Button variant="danger">Delete</Button>
                  <Button variant="primary" pending>
                    Working
                  </Button>
                </div>
              </div>
            </section>

            <Divider />

            <section className="flex flex-col gap-5">
              <SectionHeading title="States" as="h3" />
              <Notice tone="accent" title="We are researching your topics" action={<Button size="sm">View progress</Button>}>
                First results usually take a few minutes. You can leave this page.
              </Notice>
              <Notice tone="caution" title="Research is paused for maintenance">Please try again shortly.</Notice>
              <Notice tone="danger" title="We could not finish this research">Nothing was lost. Start it again, or try a narrower question.</Notice>
              <EmptyState title="No saved posts yet" action={<ButtonLink href="#" variant="primary">Start research</ButtonLink>}>
                Posts you save from research or your dashboard appear here.
              </EmptyState>
              <div className="rounded-lg border border-line p-5">
                <div className="flex items-center gap-3">
                  <Skeleton className="size-9 rounded-full" />
                  <div className="flex flex-1 flex-col gap-2">
                    <Skeleton className="w-40" />
                    <Skeleton className="h-3 w-28" />
                  </div>
                </div>
                <SkeletonText lines={3} className="mt-4" />
              </div>
            </section>
          </div>

          <aside className="flex flex-col gap-8">
            <div>
              <Eyebrow>Your topics</Eyebrow>
              <ul className="mt-3 flex flex-col divide-y divide-line border-y border-line">
                {["Technical SEO", "Local SEO", "AI search"].map((t) => (
                  <li key={t} className="flex items-center justify-between py-3">
                    <span className="font-medium">{t}</span>
                    <Tag tone={t === "AI search" ? "accent" : "neutral"}>{t === "AI search" ? "Researching" : "Ready"}</Tag>
                  </li>
                ))}
              </ul>
            </div>
            <dl className="grid grid-cols-2 gap-6">
              <Stat label="Usual views" value="4,012" hint="Median of 14 posts" />
              <Stat label="Breakouts" value="3" hint="Last 60 days" />
              <Stat label="Followers" value="4.2K" />
              <div>
                <dt className="text-small text-muted">Followers over time</dt>
                <dd className="mt-2">
                  <Sparkline values={[3900, 3950, 4010, 4080, 4200]} label="Followers over five checks" />
                </dd>
              </div>
            </dl>
          </aside>
        </div>
      </Page>
    </AppFrame>
  );
}

const base = {
  platform: "x" as const,
  post_type: "original" as const,
  media_type: "image" as const,
  relevance: 0.92,
  evidence_kind: "provider_reported" as const,
};

const SAMPLE: EvidenceItem[] = [
  {
    ...base,
    alias: "P1",
    post_id: "demo-1",
    platform_post_id: "2000000000000000001",
    url: "https://x.com/demo_seo_ana/status/2000000000000000001",
    handle: "demo_seo_ana",
    display_name: "Ana (demo)",
    followers: 4200,
    text: "I audited 50 local business sites this month.\n\n43 of them had the same problem, and it takes 10 minutes to fix.\n\nHere is the exact checklist I use (screenshots below) 🧵",
    posted_at: "2026-12-07T15:12:00.000Z",
    observed_at: "2026-12-11T05:40:00.000Z",
    metrics: { views: 124000, likes: 3100, replies: 212, reposts: 640, quotes: 44, bookmarks: 1200 },
    classification: "verified_outlier",
    score: 94,
    performance: "Reached 124K views against this creator's usual 4K (median of 14 recent posts): 31× their usual.",
    facts: { age_hours: 86, engagement_rate: 0.0419, follower_reach: 29.5, baseline_median_views: 4012, baseline_sample: 14, baseline_reliability: "reliable", outlier_ratio: 30.9, niche_percentile: 0.97, observed_velocity: 310, observation_count: 2 },
    flags: { typical_for_account: false, large_account_unverified: false, still_growing: false, exceptional: true, small_account: true, views_unavailable: false, weak_engagement: false },
    role: "example",
    analysis: { hook: "Opens with a specific, surprising count from first-hand work", hook_type: "data", format: "Checklist thread with screenshots", angle: null },
  },
  {
    ...base,
    alias: "P2",
    post_id: "demo-2",
    platform_post_id: "2000000000000000002",
    url: "https://x.com/demo_bigseo/status/2000000000000000002",
    handle: "demo_bigseo",
    display_name: "Big SEO Account (demo)",
    followers: 412000,
    text: "Technical SEO in 2027 is mostly about making your pages easy for machines to quote. Structure beats volume.",
    posted_at: "2026-12-08T09:00:00.000Z",
    observed_at: "2026-12-11T05:41:00.000Z",
    metrics: { views: 88000, likes: 1400, replies: 96, reposts: 210, quotes: null, bookmarks: 380 },
    classification: "high_performer",
    score: 52,
    performance: "88K views is strong reach for this subject, but it is in line with this account's usual 81K.",
    facts: { age_hours: 68, engagement_rate: 0.0237, follower_reach: 0.21, baseline_median_views: 81000, baseline_sample: 16, baseline_reliability: "reliable", outlier_ratio: 1.09, niche_percentile: 0.93, observed_velocity: null, observation_count: 1 },
    flags: { typical_for_account: true, large_account_unverified: false, still_growing: false, exceptional: false, small_account: false, views_unavailable: false, weak_engagement: false },
    role: "example",
    analysis: null,
  },
  {
    ...base,
    alias: "P3",
    post_id: "demo-3",
    platform_post_id: "2000000000000000003",
    url: "https://x.com/demo_newvoice/status/2000000000000000003",
    handle: "demo_newvoice",
    display_name: null,
    followers: 860,
    media_type: "none",
    text: "Tried the new crawl report on a 12-page site. It flagged three things my paid tool missed. Writing it up now.",
    posted_at: "2026-12-10T21:30:00.000Z",
    observed_at: "2026-12-11T05:42:00.000Z",
    metrics: { views: 6400, likes: 180, replies: 22, reposts: 31, quotes: null, bookmarks: null },
    classification: "emerging",
    score: 58,
    performance: "6.4K views in 8 hours from an account with 860 followers. Too early and too little history to call a breakout.",
    facts: { age_hours: 8, engagement_rate: 0.036, follower_reach: 7.4, baseline_median_views: null, baseline_sample: null, baseline_reliability: null, outlier_ratio: null, niche_percentile: 0.71, observed_velocity: null, observation_count: 1 },
    flags: { typical_for_account: false, large_account_unverified: false, still_growing: true, exceptional: false, small_account: true, views_unavailable: false, weak_engagement: false },
    role: "emerging",
    analysis: null,
  },
  {
    ...base,
    alias: "P4",
    post_id: "demo-4",
    platform_post_id: "2000000000000000004",
    url: "https://x.com/demo_shopowner/status/2000000000000000004",
    handle: "demo_shopowner",
    display_name: "Shop owner (demo)",
    followers: null,
    media_type: "none",
    text: "Why does every SEO guide assume I have a developer? I run a bakery. I just want to know which three things to fix first.",
    posted_at: "2026-12-09T12:05:00.000Z",
    observed_at: "2026-12-11T05:43:00.000Z",
    metrics: { views: null, likes: 41, replies: 17, reposts: 3, quotes: null, bookmarks: null },
    classification: "discussion",
    score: 24,
    performance: "On-topic conversation with ordinary reach. View count was not reported.",
    facts: { age_hours: 41, engagement_rate: null, follower_reach: null, baseline_median_views: null, baseline_sample: null, baseline_reliability: null, outlier_ratio: null, niche_percentile: null, observed_velocity: null, observation_count: 1 },
    flags: { typical_for_account: false, large_account_unverified: false, still_growing: false, exceptional: false, small_account: false, views_unavailable: true, weak_engagement: false },
    role: "discussion",
    analysis: null,
  },
];
