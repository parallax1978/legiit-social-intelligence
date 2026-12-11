import type { Metadata } from "next";
import Link from "next/link";
import { MarketingShell } from "@/components/marketing/MarketingShell";
import { ButtonLink } from "@/components/ui/Button";

export const metadata: Metadata = {
  title: "Page not found",
  robots: { index: false, follow: true },
};

const PLACES = [
  { href: "/topics", label: "Topics", body: "What is working, subject by subject." },
  { href: "/platforms", label: "Platforms", body: "Where we research today." },
  { href: "/developers", label: "Developers", body: "The API, MCP server and browser extension." },
];

/** Any address that does not exist, anywhere on the site. */
export default function NotFound() {
  return (
    <MarketingShell>
      <div className="page-x mx-auto w-full max-w-page py-16 sm:py-24">
        <div className="max-w-2xl">
          <p className="text-small font-semibold text-accent">Page not found</p>
          <h1 className="mt-3 text-title text-fg sm:text-headline">We could not find that page</h1>
          <p className="mt-4 text-lead text-muted">
            The link may be out of date, or the page may have moved. If someone shared it with you, they may have switched it off.
          </p>
          <div className="mt-8 flex flex-wrap items-center gap-x-6 gap-y-4">
            <ButtonLink href="/" variant="secondary" size="lg">
              Go to the home page
            </ButtonLink>
          </div>
        </div>
        <ul className="mt-14 grid max-w-3xl gap-x-10 gap-y-6 border-t border-line pt-8 sm:grid-cols-3">
          {PLACES.map((p) => (
            <li key={p.href}>
              <Link href={p.href} className="text-item text-fg hover:text-accent">
                {p.label}
              </Link>
              <p className="mt-1 text-[0.9375rem] text-muted">{p.body}</p>
            </li>
          ))}
        </ul>
      </div>
    </MarketingShell>
  );
}
