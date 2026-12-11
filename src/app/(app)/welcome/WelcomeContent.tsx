import "server-only";
import { ArrowRight } from "lucide-react";
import { Eyebrow, Skeleton, SkeletonText } from "@/components/ui/Basics";
import { ButtonLink } from "@/components/ui/Button";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { FollowTopicButton } from "@/components/topics/TopicControls";
import { TopicStatusDot } from "@/components/topics/TopicRail";
import { TOPIC_STATUS_LABEL } from "@/components/today/wording";
import { requireActor } from "@/lib/auth/actor";
import { requestTime } from "@/lib/auth/clock";
import { getProfile } from "@/lib/auth/profile";
import { listMyTopics, MAX_FOLLOWED_TOPICS, suggestTopics, type MyTopic, type TopicSuggestion } from "@/lib/feed/topics";
import { followFromWelcomeAction, skipWelcomeAction } from "./actions";
import { WelcomeForm } from "./WelcomeForm";

const PLATFORMS_IN_DEVELOPMENT = ["Facebook", "Instagram", "TikTok", "YouTube"];

function SkipForNow() {
  return (
    <form action={skipWelcomeAction}>
      <SubmitButton variant="ghost" size="sm">
        Skip for now
      </SubmitButton>
    </form>
  );
}

/** The welcome page for the signed-in customer. */
export async function WelcomeContent() {
  const actor = await requireActor();
  const now = requestTime();
  const [profile, topics, suggestions] = await Promise.all([
    getProfile(actor).catch(() => null),
    listMyTopics(actor, { now }).catch((): MyTopic[] => []),
    suggestTopics(actor, { limit: 8 }).catch((): TopicSuggestion[] => []),
  ]);
  const full = topics.length >= MAX_FOLLOWED_TOPICS;

  return (
    <main className="page-x mx-auto w-full max-w-reading flex-1 py-8 sm:py-12">
      <div className="flex items-center justify-between gap-4">
        <Eyebrow>Welcome{profile?.display_name ? `, ${profile.display_name}` : ""}</Eyebrow>
        <SkipForNow />
      </div>

      <h1 className="mt-4 text-title text-fg">What do you create, and for whom?</h1>
      <p className="mt-3 text-lead text-muted">
        Tell us in your own words. We&apos;ll turn it into topics, research what is working on them and build your dashboard around it. This is
        optional: you can change it any time.
      </p>

      <div className="mt-8">
        <WelcomeForm initial={profile?.business_context ?? ""} />
      </div>

      <section aria-labelledby="pick-heading" className="mt-12 border-t border-line pt-8">
        <h2 id="pick-heading" className="text-section text-fg">
          Or pick topics to follow
        </h2>
        <p className="mt-1 text-muted">We start researching a topic as soon as you follow it.</p>

        {topics.length > 0 ? (
          <div className="mt-5 rounded-lg border border-line bg-surface p-5">
            <h3 className="text-small font-medium text-fg">You follow</h3>
            <ul className="mt-2 space-y-2">
              {topics.map((topic) => (
                <li key={topic.id} className="flex items-center gap-3">
                  <TopicStatusDot status={topic.status} />
                  <span className="min-w-0 flex-1 truncate text-fg">{topic.name}</span>
                  <span className="shrink-0 text-small text-muted">{TOPIC_STATUS_LABEL[topic.status]}</span>
                </li>
              ))}
            </ul>
            <ButtonLink href="/today" variant="primary" size="sm" className="mt-4" iconRight={<ArrowRight className="size-4" aria-hidden="true" />}>
              Go to your dashboard
            </ButtonLink>
          </div>
        ) : null}

        {suggestions.length > 0 ? (
          <ul className="mt-5 flex flex-wrap gap-2" aria-label="Suggested topics">
            {suggestions.map((s) => (
              <li key={s.id}>
                <FollowTopicButton topicId={s.id} name={s.name} disabled={full} follow={followFromWelcomeAction} />
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-5 text-small text-muted">
            We don&apos;t have topics to suggest yet. Describe what you create above and we&apos;ll set them up for you.
          </p>
        )}
        {full ? (
          <p className="mt-3 text-small text-muted">You follow {MAX_FOLLOWED_TOPICS} topics, the most we keep up to date for one account.</p>
        ) : null}
      </section>

      <p className="mt-12 text-small text-subtle">
        We research public posts on X today. {PLATFORMS_IN_DEVELOPMENT.join(", ").replace(/, ([^,]*)$/, " and $1")} are in development.
      </p>
    </main>
  );
}

export function WelcomeSkeleton() {
  return (
    <main aria-busy="true" aria-label="Loading" className="page-x mx-auto w-full max-w-reading flex-1 py-8 sm:py-12">
      <div className="flex items-center justify-between">
        <Skeleton className="h-4 w-24" />
        <Skeleton className="h-8 w-28" />
      </div>
      <Skeleton className="mt-5 h-9 w-3/4" />
      <SkeletonText lines={2} className="mt-4" />
      <Skeleton className="mt-8 h-32 w-full" />
      <Skeleton className="mt-4 h-12 w-48" />
    </main>
  );
}
