/*
 * LEGAL REVIEW REQUIRED BEFORE LAUNCH.
 *
 * These terms were written by the engineering team in plain English to match what the product
 * does (as of the "last updated" date below). They have NOT been reviewed by a lawyer. The owner
 * must have them reviewed before launch and must fill in:
 *   - the legal entity that provides the service, its address and the governing law and courts;
 *   - a monitored contact address (none is configured in the product today);
 *   - anything about paid plans, billing and refunds if paid plans are introduced (the product
 *     offers free accounts with daily allowances today);
 *   - the liability wording the business is prepared to stand behind.
 * Keep it accurate: when the product changes, these terms must change with it.
 */
import type { Metadata } from "next";
import { LegalLink, LegalList, LegalPage, type LegalSection } from "@/components/marketing/Legal";

export const metadata: Metadata = {
  title: "Terms of use",
  description: "The terms for using Legiit Intelligence, in plain English.",
  alternates: { canonical: "/terms" },
};

const UPDATED = "11 December 2026";

const SECTIONS: LegalSection[] = [
  {
    id: "about",
    title: "About these terms",
    content: (
      <>
        <p>
          These terms apply when you use Legiit Intelligence, a Legiit product, on this website, through its API or MCP server, or with its browser
          extension. By creating an account or using the service you agree to them. If you use it for a business, you agree on behalf of that business.
        </p>
        <p>Legiit Intelligence is independent and not affiliated with X Corp.</p>
      </>
    ),
  },
  {
    id: "account",
    title: "Your account",
    content: (
      <LegalList
        items={[
          "Give a real email address that you can receive mail at, and keep your password to yourself.",
          "An account is for one person. You are responsible for what is done with your account and your developer keys.",
          "Keep developer keys secret. If one may have been seen by someone else, revoke it in Settings straight away.",
          "Tell us if you think someone else has used your account.",
        ]}
      />
    ),
  },
  {
    id: "service",
    title: "What the service is, and what it is not",
    content: (
      <>
        <p>
          Legiit Intelligence researches public posts on X. It measures the posts it finds, compares each one with its creator&rsquo;s usual results, and
          gives you findings, interpretation and ideas, with links to the posts behind them.
        </p>
        <LegalList
          items={[
            "Searches return samples of public posts, not every post. Findings describe what we found, not everything that exists.",
            "Numbers are what we observed at the time shown. They can change afterwards, and sometimes a number is not available at all.",
            "Interpretation and ideas are our reading of the evidence, labelled as such. They are not advice, and we do not promise any result from following them.",
            "We work only with X today. Other platforms are in development and are not part of the service until we say so.",
          ]}
        />
      </>
    ),
  },
  {
    id: "allowances",
    title: "Allowances and fair use",
    content: (
      <>
        <p>
          Each account has daily allowances for research, creator reports and drafts, and the API and MCP server have request limits. We show what you
          have left in the product and in API answers. We may change allowances and limits to keep the service working well for everyone.
        </p>
      </>
    ),
  },
  {
    id: "acceptable-use",
    title: "Acceptable use",
    content: (
      <>
        <p>You agree not to:</p>
        <LegalList
          items={[
            "break the law, or help anyone else to, with the service;",
            "use it to harass, stalk, threaten or target any person, or to build profiles of private individuals;",
            "try to get around allowances or limits, for example with several accounts or shared keys;",
            "copy, resell or offer the service or its library as your own product, or collect it in bulk by automated means other than the API within its limits;",
            "try to reach data that is not yours, test the service's security without our written permission, or disrupt it;",
            "use what you get from the service in a way that breaks X's rules or other people's rights, including copying their posts as your own.",
          ]}
        />
        <p>We may suspend or close an account that breaks these rules, and we may revoke developer keys that are being misused.</p>
      </>
    ),
  },
  {
    id: "content",
    title: "Content and ownership",
    content: (
      <>
        <p>
          Posts on X belong to the people who wrote them. We show them as evidence, with their author&rsquo;s handle and a link to the original. Anyone
          can ask us to take a post or an account out with the <LegalLink href="/removal">removal request form</LegalLink>.
        </p>
        <p>
          Drafts we write for you are original text meant for you to use, edit and publish as your own. You are responsible for what you publish: check
          drafts before you use them, and make sure they suit your situation.
        </p>
        <p>
          What you put into the service (your questions, notes and descriptions) stays yours. You let us use it to provide the service to you. The
          Legiit Intelligence software, design, findings library and brand belong to Legiit.
        </p>
      </>
    ),
  },
  {
    id: "sharing",
    title: "Links you share",
    content: (
      <p>
        You can share a link to a piece of your research, a creator report or a draft. Anyone with the link can see it as it was when you shared it,
        without signing in. Share only what you are happy for others to see. You can switch a link off at any time; posts removed from Legiit
        Intelligence also disappear from shared links.
      </p>
    ),
  },
  {
    id: "changes-to-service",
    title: "Changes to the service",
    content: (
      <p>
        We improve Legiit Intelligence all the time, so features may change, and some may be added or withdrawn. We may also pause the service for
        maintenance or when something outside our control goes wrong.
      </p>
    ),
  },
  {
    id: "ending",
    title: "Ending your use",
    content: (
      <p>
        You can stop using the service and delete your account at any time in your settings. Deleting it removes your research, saved items, drafts and
        other work, as described in our <LegalLink href="/privacy">privacy policy</LegalLink>. We may close an account that breaks these terms.
      </p>
    ),
  },
  {
    id: "liability",
    title: "Our responsibility to you",
    content: (
      <>
        <p>
          We provide the service with care, but as it is and as available. As far as the law allows, we are not responsible for decisions you make based
          on it, for losses that were not foreseeable, or for business losses such as lost profit or opportunity.
        </p>
        <p>Nothing in these terms limits responsibility that cannot be limited by law.</p>
      </>
    ),
  },
  {
    id: "changes",
    title: "Changes to these terms",
    content: (
      <p>
        If we change these terms, we will update this page and the date at the top. If you keep using the service after a change, the new terms apply.
        Questions about these terms can go to Legiit support.
      </p>
    ),
  },
];

export default function TermsPage() {
  return (
    <LegalPage
      title="Terms of use"
      updated={UPDATED}
      summary={
        <p>
          In short: use Legiit Intelligence fairly and lawfully, keep your account and keys safe, and treat our findings as well-evidenced research, not
          guarantees. Posts belong to their authors; the drafts we write for you are yours to use.
        </p>
      }
      sections={SECTIONS}
    />
  );
}
