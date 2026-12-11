import type { Metadata } from "next";
import { Suspense } from "react";
import { HomeClosing, HomeExamples, HomeExamplesSkeleton, HomeHero, HowItWorks, PlatformsBand, WhyTrust } from "@/components/marketing/Home";
import { MarketingShell } from "@/components/marketing/MarketingShell";

export const metadata: Metadata = {
  title: { absolute: "Legiit Intelligence — see what is genuinely working on social media" },
  description:
    "We find the posts in your subject that did far better than their creator's usual results, measure them, and show you the ideas, hooks and formats behind them, with every claim linked to its posts.",
  alternates: { canonical: "/" },
};

/**
 * The public home page. Everything is prerendered except the examples, which come from the
 * library's cache (refreshed every few hours) and stream in behind a skeleton of the same shape.
 */
export default function HomePage() {
  return (
    <MarketingShell>
      <HomeHero />
      <Suspense fallback={<HomeExamplesSkeleton />}>
        <HomeExamples />
      </Suspense>
      <HowItWorks />
      <WhyTrust />
      <PlatformsBand />
      <HomeClosing />
    </MarketingShell>
  );
}
