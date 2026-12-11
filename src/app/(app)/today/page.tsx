import type { Metadata } from "next";
import { Suspense } from "react";
import { TodayContent } from "@/components/today/TodayContent";
import { TodaySkeleton } from "@/components/today/TodaySkeleton";

export const metadata: Metadata = {
  title: "Today",
  description: "What to know and create today, from what we found on your topics.",
};

/** The Intelligence dashboard. The page shell is static; the customer's data streams in. */
export default function TodayPage() {
  return (
    <Suspense fallback={<TodaySkeleton />}>
      <TodayContent />
    </Suspense>
  );
}
