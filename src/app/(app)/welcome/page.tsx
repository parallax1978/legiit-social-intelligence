import type { Metadata } from "next";
import { Suspense } from "react";
import { WelcomeContent, WelcomeSkeleton } from "./WelcomeContent";

export const metadata: Metadata = {
  title: "Welcome",
  description: "Tell us what you create, and we'll research it for you.",
};

/** Onboarding: one question, optional, with "Skip for now" always in view. */
export default function WelcomePage() {
  return (
    <Suspense fallback={<WelcomeSkeleton />}>
      <WelcomeContent />
    </Suspense>
  );
}
