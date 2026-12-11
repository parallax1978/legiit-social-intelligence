import { Skeleton, SkeletonText } from "@/components/ui/Basics";

/** Placeholder for a page while the session is checked. Deterministic, shaped like a page. */
export function PageFallback() {
  return (
    <div aria-busy="true" className="page-x mx-auto w-full max-w-page flex-1 py-8 sm:py-10">
      <Skeleton className="h-4 w-40" />
      <Skeleton className="mt-4 h-8 w-full max-w-xl" />
      <SkeletonText lines={3} className="mt-8 max-w-2xl" />
      <div className="mt-10 grid gap-6 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <Skeleton className="h-64" />
        <Skeleton className="hidden h-64 lg:block" />
      </div>
    </div>
  );
}
