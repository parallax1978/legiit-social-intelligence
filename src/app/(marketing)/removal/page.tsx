import type { Metadata } from "next";
import Link from "next/link";
import { PageIntro } from "@/components/marketing/MarketingShell";
import { RemovalForm } from "@/components/marketing/RemovalForm";

export const metadata: Metadata = {
  title: "Request removal",
  description: "Ask us to take a post or an X account out of Legiit Intelligence. No account needed.",
  alternates: { canonical: "/removal" },
};

const NEXT_STEPS: { title: string; body: string }[] = [
  {
    title: "Straight away",
    body: "While we review your request, an account named in it no longer has a public page or a place in our rankings, and findings that rest only on a named post are taken off our public pages.",
  },
  {
    title: "When we review it",
    body: "A person at Legiit looks at every request. If we agree, we take the post or account out everywhere: research, findings, saved items and links people have shared.",
  },
  {
    title: "Afterwards",
    body: "Once a post or account has been removed, we do not add it back. If you gave an email address, we may use it to contact you about this request, and for nothing else.",
  },
];

/** The public removal request page. The form posts to a server action; nothing here reads request data. */
export default function RemovalPage() {
  return (
    <>
      <PageIntro kicker="Request removal" title="Ask us to remove a post or an account">
        If you wrote a post on X, or run an account, and do not want it in Legiit Intelligence, tell us here. You do not need an account, and you do not
        need to give a reason.
      </PageIntro>
      <div className="page-x mx-auto w-full max-w-page pb-16 sm:pb-24">
        <div className="grid gap-12 border-t border-line pt-10 lg:grid-cols-[minmax(0,7fr)_minmax(0,5fr)] lg:gap-16">
          <section aria-labelledby="removal-form-title" className="min-w-0 max-w-xl">
            <h2 id="removal-form-title" className="text-section text-fg">
              Your request
            </h2>
            <p className="mt-1 text-muted">Tell us which post or account you mean. Everything else is optional.</p>
            <div className="mt-6">
              <RemovalForm />
            </div>
          </section>
          <section aria-labelledby="removal-next-title" className="min-w-0">
            <h2 id="removal-next-title" className="text-section text-fg">
              What happens next
            </h2>
            <ol className="mt-5 flex flex-col gap-6">
              {NEXT_STEPS.map((step, i) => (
                <li key={step.title} className="flex gap-4">
                  <span
                    aria-hidden="true"
                    className="nums inline-flex size-7 shrink-0 items-center justify-center rounded-full bg-accent-soft text-small font-semibold text-accent"
                  >
                    {i + 1}
                  </span>
                  <div className="min-w-0">
                    <h3 className="text-item text-fg">{step.title}</h3>
                    <p className="mt-1 text-[0.9375rem] leading-6 text-muted">{step.body}</p>
                  </div>
                </li>
              ))}
            </ol>
            <p className="mt-8 text-small text-muted">
              Only public posts on X are in Legiit Intelligence. Removing something here does not remove it from X. Read more in our{" "}
              <Link href="/privacy#removal" className="font-medium text-accent underline underline-offset-4">
                privacy policy
              </Link>
              .
            </p>
          </section>
        </div>
      </div>
    </>
  );
}
