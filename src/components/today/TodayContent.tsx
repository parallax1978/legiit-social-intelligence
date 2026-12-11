import "server-only";
import Link from "next/link";
import { after } from "next/server";
import type { ReactNode } from "react";
import { EmptyState, ErrorState, Notice, SectionHeading } from "@/components/ui/Basics";
import { ButtonLink } from "@/components/ui/Button";
import { TimeAgo } from "@/components/ui/Small";
import { ReloadButton } from "@/components/shell/ReloadButton";
import { TopicRail, TopicStatusDot } from "@/components/topics/TopicRail";
import { requestBrief } from "@/lib/agents/briefing";
import { requireActor, type Actor } from "@/lib/auth/actor";
import { requestTime } from "@/lib/auth/clock";
import { getProfile } from "@/lib/auth/profile";
import { logEvent } from "@/lib/events";
import { touchLastSeen } from "@/lib/feed/state";
import { getToday, utcDay } from "@/lib/feed/today";
import { MAX_FOLLOWED_TOPICS, suggestTopics, type TopicSuggestion } from "@/lib/feed/topics";
import type { Finding, TodayView } from "@/lib/feed/types";
import { countLiveJobs, requestWorkerRun } from "@/lib/jobs";
import { AskBox } from "./AskBox";
import { BriefIdea } from "./BriefIdea";
import { FindingCard, FindingLink } from "./FindingCard";
import { needsWatching, progressSignature } from "./progress";
import { ProgressWatcher } from "./ProgressWatcher";
import { SeenTracker } from "./SeenTracker";
import { ShowMore } from "./ShowMore";
import { WarmingUp } from "./WarmingUp";
import { TOPIC_STATUS_LABEL, briefDayLabel, longDateIn, stripRefs } from "./wording";

/** Findings shown at first per list; the rest are one click away. */
const FIRST_SHOWN = 3;
const SUGGESTIONS = 6;

/**
 * The Intelligence dashboard ("What should I know and create today?") for the signed-in customer.
 * Everything comes from getToday and the feed services; nothing is shown that was not found.
 */
export async function TodayContent() {
  const actor = await requireActor();
  const now = requestTime();

  let view: TodayView;
  try {
    view = await getToday(actor, { now });
  } catch (err) {
    await logEvent("warn", "app.today", "The dashboard could not be loaded", { code: err instanceof Error ? err.name : "error" }, "today_load_failed");
    return <TodayUnavailable />;
  }

  const [suggestions, resolvingJobs, profile] = await Promise.all([
    suggestTopics(actor, { limit: SUGGESTIONS }).catch((): TopicSuggestion[] => []),
    countLiveJobs({ kind: "topics.resolve", userId: actor.userId }).catch(() => 0),
    getProfile(actor).catch(() => null),
  ]);
  const resolving = resolvingJobs > 0;

  noteVisit(actor, now);

  const personal = view.topics.length > 0;
  const warming = view.warmingUp || (!personal && resolving);
  const watch = needsWatching(view.topics, resolving);
  const findings = allFindings(view);
  const byId = new Map(findings.map((f) => [f.id, f]));
  const unseen = findings.filter((f) => f.seen === false).map((f) => f.id);

  return (
    <main className="page-x mx-auto w-full max-w-page flex-1 py-8 sm:py-10">
      <TodayHeader view={view} now={now} timeZone={profile?.timezone ?? null} warming={warming} resolving={resolving} />

      <MobileShortcuts topics={view.topics} />

      {!actor.emailVerified ? (
        <Notice
          tone="caution"
          className="mt-6"
          title="Confirm your email address"
          action={
            <ButtonLink href="/check-email?for=signup" size="sm" variant="secondary">
              Send the link again
            </ButtonLink>
          }
        >
          Research and drafts start once you have confirmed your email address. Use the link in the email we sent you.
        </Notice>
      ) : null}

      <div className="mt-8 grid gap-10 lg:grid-cols-[minmax(0,1fr)_20rem] xl:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="min-w-0 space-y-12">
          {warming ? (
            <WarmingUp topics={view.topics} resolving={resolving} />
          ) : (
            <>
              {!personal ? <PopularIntro /> : null}
              <KnowSection view={view} byId={byId} personal={personal} />
              <CreateSection view={view} byId={byId} personal={personal} />
              <AudienceSection view={view} personal={personal} />
              <CreatorsSection view={view} personal={personal} />
            </>
          )}
        </div>

        <aside aria-label="Your topics and questions" className="space-y-6 lg:self-start">
          <TopicRail
            topics={view.topics}
            suggestions={suggestions.map((s) => ({ id: s.id, name: s.name, reason: s.reason }))}
            maxTopics={MAX_FOLLOWED_TOPICS}
            resolving={resolving}
          />
          <AskBox />
        </aside>
      </div>

      <SeenTracker watchKey={unseen.join(",")} />
      {watch ? <ProgressWatcher signature={progressSignature(view.topics, resolving)} /> : null}
    </main>
  );
}

/**
 * After the page is sent: note the visit (it decides whose briefing gets written) and ask for
 * today's briefing, starting the worker when one was queued. Failures are recorded, never shown.
 */
function noteVisit(actor: Actor, now: Date): void {
  after(async () => {
    try {
      await touchLastSeen(actor, { now });
      const brief = await requestBrief(actor.userId, now);
      if (brief.queued) await requestWorkerRun();
    } catch (err) {
      await logEvent("warn", "app.today", "Could not note a dashboard visit", { code: err instanceof Error ? err.name : "error" }, "today_visit_failed");
    }
  });
}

function allFindings(view: TodayView): Finding[] {
  return [...view.standouts, ...view.momentum, ...view.patterns, ...view.voices, ...view.opportunities, ...view.creators];
}

/* ------------------------------------------------------------------------------------------------
 * Header
 * ---------------------------------------------------------------------------------------------- */

function TodayHeader({
  view,
  now,
  timeZone,
  warming,
  resolving,
}: {
  view: TodayView;
  now: Date;
  timeZone: string | null;
  warming: boolean;
  resolving: boolean;
}) {
  const personal = view.topics.length > 0;
  const brief = view.brief;
  const briefDay = brief && brief.date !== utcDay(now) ? briefDayLabel(brief.date) : null;
  const hasFindings = allFindings(view).length > 0;

  let headline: string;
  let lead: ReactNode;
  if (warming) {
    headline = personal ? "We're researching your topics" : "We're setting up your dashboard";
    lead = personal
      ? "Your first findings appear here as soon as the evidence supports them."
      : "We're turning what you told us into topics to follow. Your first findings appear here as soon as the evidence supports them.";
  } else if (brief && personal) {
    headline = stripRefs(brief.content.headline);
    lead = briefDay ? `From your briefing of ${briefDay}. Below: the strongest findings on your topics since then.` : "Your briefing for today, built from what we found on your topics.";
  } else if (!personal) {
    headline = resolving ? "We're setting up your dashboard" : "What's standing out on X right now";
    lead = "Popular right now across the subjects we follow. Tell us what you create and this page becomes about your topics.";
  } else if (hasFindings) {
    headline = "What to know and create today";
    lead = "The strongest findings on your topics, with the posts behind them.";
  } else {
    headline = "Nothing new on your topics just now";
    lead = "We keep researching your topics and add findings here as soon as the evidence supports them.";
  }

  return (
    <header className="max-w-3xl">
      <p className="text-label uppercase text-muted">{longDateIn(now, timeZone)}</p>
      <h1 className="mt-2 text-title text-fg [overflow-wrap:anywhere]">{headline}</h1>
      <p className="mt-3 text-lead text-muted">{lead}</p>
      {view.freshAsOf && !warming ? (
        <p className="mt-2 text-small text-subtle">
          <TimeAgo value={view.freshAsOf} prefix="Newest evidence confirmed" />
        </p>
      ) : null}
    </header>
  );
}

/** Phones: the rail sits below the findings, so its essentials are one tap away from the top. */
function MobileShortcuts({ topics }: { topics: TodayView["topics"] }) {
  const shown = topics.slice(0, 4);
  const more = topics.length - shown.length;
  return (
    <div className="mt-5 flex flex-wrap items-center gap-x-3 gap-y-2 lg:hidden">
      {shown.length > 0 ? (
        <ul className="flex flex-wrap items-center gap-2" aria-label="Your topics">
          {shown.map((topic) => (
            <li key={topic.id} className="inline-flex h-7 max-w-48 items-center gap-1.5 rounded-full border border-line bg-surface px-2.5 text-small text-fg">
              <TopicStatusDot status={topic.status} />
              <span className="truncate">{topic.name}</span>
              <span className="sr-only">: {TOPIC_STATUS_LABEL[topic.status]}</span>
            </li>
          ))}
          {more > 0 ? <li className="text-small text-muted">+{more} more</li> : null}
        </ul>
      ) : null}
      <a href="#your-topics" className="text-small font-medium text-accent hover:underline">
        {topics.length > 0 ? "Manage topics" : "Add topics"}
      </a>
      <a href="#ask-anything" className="text-small font-medium text-accent hover:underline">
        Ask anything
      </a>
    </div>
  );
}

function PopularIntro() {
  return (
    <Notice
      tone="accent"
      title="Make this page about what you create"
      action={
        <ButtonLink href="/welcome" size="sm" variant="primary">
          Tell us what you create
        </ButtonLink>
      }
    >
      You don&apos;t follow any topics yet, so below is what is strongest across our library right now. Tell us what you create, or add a
      topic, and we&apos;ll research it for you.
    </Notice>
  );
}

/* ------------------------------------------------------------------------------------------------
 * Sections
 * ---------------------------------------------------------------------------------------------- */

/** Each card names its topic unless the customer follows a single topic (then it goes without saying). */
function cards(findings: readonly Finding[], showTopic: boolean): ReactNode[] {
  return findings.map((f) => <FindingCard key={f.id} finding={f} showTopic={showTopic} />);
}

function SubHeading({ id, children, description }: { id?: string; children: ReactNode; description?: ReactNode }) {
  return (
    <div className="mb-4 mt-8 first:mt-0">
      <h3 id={id} className="text-item text-fg">
        {children}
      </h3>
      {description ? <p className="mt-0.5 text-small text-muted">{description}</p> : null}
    </div>
  );
}

function KnowSection({ view, byId, personal }: { view: TodayView; byId: ReadonlyMap<string, Finding>; personal: boolean }) {
  const showTopic = view.topics.length !== 1;
  const know = personal ? (view.brief?.content.know ?? []) : [];
  const empty = view.standouts.length === 0 && view.momentum.length === 0 && view.patterns.length === 0 && know.length === 0;
  return (
    <section aria-labelledby="know-heading">
      <SectionHeading title={<span id="know-heading">What to know</span>} description="Standout posts, subjects gaining momentum and what keeps working." />
      <div className="mt-6">
        {know.length > 0 ? (
          <div className="mb-8 rounded-lg border border-line bg-sunken p-5 sm:p-6">
            <h3 className="text-label uppercase text-muted">From your briefing</h3>
            <ol className="mt-3 space-y-3">
              {know.map((item, i) => (
                <li key={item.finding_id} className="flex gap-3">
                  <span aria-hidden="true" className="nums mt-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-full bg-surface text-small font-semibold text-accent">
                    {i + 1}
                  </span>
                  <p className="min-w-0 text-[0.9375rem] leading-6 text-fg">
                    {stripRefs(item.line)}
                    {byId.has(item.finding_id) ? (
                      <>
                        {" "}
                        <FindingLink findingId={item.finding_id} className="whitespace-nowrap text-small">
                          See the evidence
                        </FindingLink>
                      </>
                    ) : null}
                  </p>
                </li>
              ))}
            </ol>
          </div>
        ) : null}

        {empty ? (
          <EmptyState title="Nothing stands out yet">
            {personal
              ? "When a post on your topics does far better than its creator's usual results, or a subject starts gaining momentum, it appears here."
              : "When we find posts that do far better than their creator's usual results, they appear here."}
          </EmptyState>
        ) : null}

        {view.standouts.length > 0 ? (
          <>
            <SubHeading description="Posts that did far better than usual, with the numbers.">Standout posts</SubHeading>
            <ShowMore initial={FIRST_SHOWN} noun="standout posts">
              {cards(view.standouts, showTopic)}
            </ShowMore>
          </>
        ) : null}

        {view.momentum.length > 0 ? (
          <>
            <SubHeading description="Subjects more creators are starting to post about.">Gaining momentum</SubHeading>
            <ShowMore initial={FIRST_SHOWN} noun="subjects">
              {cards(view.momentum, showTopic)}
            </ShowMore>
          </>
        ) : null}

        {view.patterns.length > 0 ? (
          <>
            <SubHeading description="Openings, formats and angles that worked for more than one creator.">What keeps working</SubHeading>
            <ShowMore initial={FIRST_SHOWN} noun="patterns">
              {cards(view.patterns, showTopic)}
            </ShowMore>
          </>
        ) : null}
      </div>
    </section>
  );
}

function CreateSection({ view, byId, personal }: { view: TodayView; byId: ReadonlyMap<string, Finding>; personal: boolean }) {
  const showTopic = view.topics.length !== 1;
  const ideas = personal ? (view.brief?.content.create ?? []) : [];
  const empty = ideas.length === 0 && view.opportunities.length === 0;
  return (
    <section aria-labelledby="create-heading">
      <SectionHeading title={<span id="create-heading">What to create</span>} description="Ideas grounded in what we found. Draft one and make it your own." />
      <div className="mt-6 space-y-4">
        {ideas.map((idea, i) => (
          <BriefIdea key={`${i}:${idea.title}`} idea={idea} findings={byId} />
        ))}
        {view.opportunities.length > 0 ? (
          <ShowMore initial={ideas.length > 0 ? 2 : FIRST_SHOWN} noun="ideas">
            {cards(view.opportunities, showTopic)}
          </ShowMore>
        ) : null}
        {empty ? (
          <EmptyState title="No ideas yet">
            Ideas appear once we have findings to build them on. Each one comes with the posts it rests on and a one-click draft.
          </EmptyState>
        ) : null}
      </div>
    </section>
  );
}

function AudienceSection({ view, personal }: { view: TodayView; personal: boolean }) {
  const showTopic = view.topics.length !== 1;
  return (
    <section aria-labelledby="audience-heading">
      <SectionHeading title={<span id="audience-heading">From the audience</span>} description="What people ask, wish for, push back on and argue about." />
      <div className="mt-6">
        {view.voices.length > 0 ? (
          <ShowMore initial={FIRST_SHOWN} noun="audience findings">
            {cards(view.voices, showTopic)}
          </ShowMore>
        ) : (
          <EmptyState title="Nothing from the audience yet">
            When people keep asking the same question or sharing the same frustration about {personal ? "your topics" : "a subject"}, it appears
            here with their own words.
          </EmptyState>
        )}
      </div>
    </section>
  );
}

function CreatorsSection({ view, personal }: { view: TodayView; personal: boolean }) {
  const showTopic = view.topics.length !== 1;
  return (
    <section aria-labelledby="creators-heading">
      <SectionHeading
        title={<span id="creators-heading">Creators to watch</span>}
        description="Accounts whose recent posts keep beating their usual results."
        action={
          <Link href="/creators" className="text-small font-medium text-accent hover:underline">
            Check any creator
          </Link>
        }
      />
      <div className="mt-6">
        {view.creators.length > 0 ? (
          <ShowMore initial={FIRST_SHOWN} noun="creators">
            {cards(view.creators, showTopic)}
          </ShowMore>
        ) : (
          <EmptyState title="No creators to watch yet">
            When an account on {personal ? "your topics" : "a subject we follow"} keeps doing better than its usual results, it appears here.
          </EmptyState>
        )}
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------------------------------------
 * Failure
 * ---------------------------------------------------------------------------------------------- */

function TodayUnavailable() {
  return (
    <main className="page-x mx-auto w-full max-w-reading flex-1 py-16">
      <ErrorState
        title="Your dashboard didn't load"
        action={
          <div className="flex flex-wrap justify-center gap-3">
            <ReloadButton />
            <ButtonLink href="/research" variant="ghost">
              Go to Research
            </ButtonLink>
          </div>
        }
      >
        We couldn&apos;t load your findings just now. Nothing is lost — please try again in a minute.
      </ErrorState>
    </main>
  );
}
