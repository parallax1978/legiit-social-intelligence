/*
 * LEGAL REVIEW REQUIRED BEFORE LAUNCH.
 *
 * This privacy policy was written by the engineering team in plain English to describe what the
 * product actually does (as of the "last updated" date below). It has NOT been reviewed by a lawyer.
 * The owner must have it reviewed for the jurisdictions Legiit operates in (for example GDPR/UK GDPR
 * and US state privacy laws) before launch, and must fill in:
 *   - the legal entity that controls the data and its postal address;
 *   - a monitored contact address for privacy requests (none is configured in the product today);
 *   - the named sub-processors, if the review requires naming them (today: hosting, database and
 *     sign-in, email delivery, and the AI search service are described by category only);
 *   - retention periods the business wants to commit to.
 * Keep it accurate: if the product starts collecting something new, this page must change with it.
 */
import type { Metadata } from "next";
import { LegalLink, LegalList, LegalPage, type LegalSection } from "@/components/marketing/Legal";

export const metadata: Metadata = {
  title: "Privacy policy",
  description: "What Legiit Intelligence collects, why, who helps us run it, and the choices you have, in plain English.",
  alternates: { canonical: "/privacy" },
};

const UPDATED = "11 December 2026";

const SECTIONS: LegalSection[] = [
  {
    id: "what-we-do",
    title: "What Legiit Intelligence does",
    content: (
      <>
        <p>
          Legiit Intelligence researches public posts on X to show what is genuinely working on social media. It finds posts on a subject, measures
          them, compares each one with its creator&rsquo;s usual results, and writes up what it found with links to the posts.
        </p>
        <p>Legiit Intelligence is independent and not affiliated with X Corp.</p>
      </>
    ),
  },
  {
    id: "account-data",
    title: "Information about you and your account",
    content: (
      <>
        <p>When you create an account and use the product, we keep:</p>
        <LegalList
          items={[
            "Your email address and your password. Your password is stored only in a scrambled form that cannot be turned back into the password.",
            "What you tell us about what you create and for whom, the topics you follow, and your settings and email choices.",
            "What you do in the product: your research questions and reports, saved items, watchlists, drafts, creator reports you ask for, and links you share.",
            "Developer keys you create. We keep only a fingerprint of each key, never the key itself.",
            "How much of your daily allowances you have used, and a record of important account events, such as signing in, changing your password or creating a key.",
            "If you arrived through someone's referral link, which link it was.",
          ]}
        />
        <p>We use this to run your account, do the research you ask for, keep the service secure and within its limits, and improve it.</p>
      </>
    ),
  },
  {
    id: "public-data",
    title: "Public posts and creators on X",
    content: (
      <>
        <p>
          To do research, we read public posts on X and public profile details of the accounts that wrote them: handle, display name, bio and follower
          count. We keep these posts and our measurements of them (views, likes, replies, reposts, quotes and bookmarks, with when we observed them) in a
          shared library, so that each post can be compared with its creator&rsquo;s usual results.
        </p>
        <p>
          We only use content that is public on X. Posts we show always carry their author&rsquo;s handle and a link to the original. Some topics,
          creator pages and examples are shown publicly on this site.
        </p>
        <p>
          If you wrote a post or run an account that appears here and want it taken out, use our <LegalLink href="/removal">removal request form</LegalLink>
          . See <LegalLink href="#removal">Removal requests</LegalLink> below.
        </p>
      </>
    ),
  },
  {
    id: "ai-service",
    title: "The AI search service we use",
    content: (
      <>
        <p>
          We search X and write up findings with the help of a third-party AI service. To do your research we send it your question, the subjects you
          follow and the short description of what you create, together with the public posts involved. We do not send it your email address or your
          password.
        </p>
        <p>
          What the AI service writes is checked against what we measured before you see it, and it is always labelled as interpretation, kept apart from
          the numbers.
        </p>
      </>
    ),
  },
  {
    id: "email",
    title: "Email",
    content: (
      <>
        <p>
          We email you about your account: confirming your address, resetting your password, and telling you when your account is deleted. These are
          needed to run your account.
        </p>
        <p>
          Other emails are your choice: when your research is finished (on unless you turn it off), a daily or weekly digest, content alerts and product
          news (off unless you turn them on). You can change these in your settings or with the unsubscribe link in any of them.
        </p>
      </>
    ),
  },
  {
    id: "cookies",
    title: "Cookies",
    content: (
      <>
        <p>We use a small number of cookies, and none for advertising or for tracking you across other sites:</p>
        <LegalList
          items={[
            "A sign-in cookie that keeps you signed in. Without it the product cannot work.",
            "A cookie that remembers whether you chose the light or dark look.",
            "If you arrive through a referral link, a cookie that remembers which link it was for 30 days, so the person who referred you can be credited when you sign up.",
          ]}
        />
      </>
    ),
  },
  {
    id: "sharing",
    title: "Who we share information with",
    content: (
      <>
        <p>We do not sell your personal information, and we do not share it for advertising.</p>
        <p>We use a few service providers to run Legiit Intelligence, each only for its part of the work:</p>
        <LegalList
          items={[
            "Hosting for the website and the application.",
            "A database and sign-in provider that stores your account and data.",
            "An email delivery provider that sends our emails.",
            "The AI search service described above.",
          ]}
        />
        <p>
          When you share a link to your research, a creator report or a draft, anyone with that link can see that one piece of work as it was when you
          shared it. It does not show your name or email address. You can switch a link off at any time, and we count how many times it was opened.
        </p>
        <p>We may also share information when the law requires it, or to protect the service and its users from fraud or abuse.</p>
      </>
    ),
  },
  {
    id: "security",
    title: "Security and limits",
    content: (
      <>
        <p>
          To stop abuse, we limit how often some things can be done from one network, such as signing up or sending removal requests. For this we keep a
          scrambled form of your network address that cannot be turned back into it, and we delete those counts after about two days.
        </p>
        <p>Access to customer data inside Legiit is limited to the people who run the service.</p>
      </>
    ),
  },
  {
    id: "deletion",
    title: "Keeping and deleting your information",
    content: (
      <>
        <p>We keep your account and your work for as long as you have an account.</p>
        <p>
          You can delete your account at any time in your settings. That permanently deletes your research, saved items, watchlists, drafts, daily
          briefs, settings and developer keys, and switches off links you shared. If your sign-in is used only for Legiit Intelligence, your email address
          and password are removed too. If you use the same sign-in for another Legiit service, it stays for that service, and you can delete it there.
        </p>
        <p>
          Public posts and measurements in the shared library are not part of your account and are not deleted with it; they can be taken out through
          a removal request. Creator reports you asked for stay in the library without any link to you.
        </p>
      </>
    ),
  },
  {
    id: "removal",
    title: "Removal requests",
    content: (
      <>
        <p>
          Anyone can ask us to take a post or an X account out of Legiit Intelligence with the <LegalLink href="/removal">removal request form</LegalLink>
          . You do not need an account. As soon as a request arrives, an account named in it stops having a public page, and findings that rest only on a
          named post are taken off our public pages while we review it. If we agree, we remove it from research, findings, saved items and shared links.
        </p>
        <p>The email address and reason you give with a request are seen only by the people who review requests, and are used only for that request.</p>
      </>
    ),
  },
  {
    id: "your-rights",
    title: "Your choices and rights",
    content: (
      <>
        <p>
          You can see and change most of your information in the product, change your email choices, and delete your account. Depending on where you
          live, you may also have the right to ask for a copy of your information, to have it corrected or deleted, or to object to how we use it. To
          make a request, contact Legiit support. We will answer within the time the law allows.
        </p>
      </>
    ),
  },
  {
    id: "changes",
    title: "Changes to this policy",
    content: (
      <p>
        If we change what we collect or how we use it, we will update this page and the date at the top.
      </p>
    ),
  },
];

export default function PrivacyPage() {
  return (
    <LegalPage
      title="Privacy policy"
      updated={UPDATED}
      summary={
        <p>
          In short: we keep what we need to run your account and your research, we read only public posts on X, we never sell your information, and you
          can delete your account and ask for posts or accounts to be removed at any time.
        </p>
      }
      sections={SECTIONS}
    />
  );
}
