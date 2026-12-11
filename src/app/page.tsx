import { ProductMark } from "@/components/brand/LegiitLogo";

/** Temporary landing page; replaced by the full public homepage. */
export default function Home() {
  return (
    <main className="page-x mx-auto flex w-full max-w-page flex-1 flex-col justify-center py-24">
      <ProductMark size="lg" />
      <h1 className="mt-10 max-w-3xl text-headline text-fg sm:text-display">
        See what is <span className="text-brand-gradient">genuinely working</span> on social media.
      </h1>
      <p className="mt-6 max-w-2xl text-lead text-muted">
        Research that separates real breakouts from big accounts doing their usual numbers, with the evidence shown for every claim.
      </p>
    </main>
  );
}
