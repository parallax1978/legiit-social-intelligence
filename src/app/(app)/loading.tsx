import { PageFallback } from "@/components/shell/Fallbacks";

/** Shown while a signed-in page loads. Deterministic and shaped like a page. */
export default function Loading() {
  return <PageFallback />;
}
