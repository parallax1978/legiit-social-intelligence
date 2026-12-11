import { Skeleton, SkeletonText } from "@/components/ui/Basics";

function CardSkeleton() {
  return (
    <div className="rounded-lg border border-line bg-surface p-5 sm:p-6">
      <div className="flex gap-3">
        <Skeleton className="h-6 w-28" />
        <Skeleton className="h-6 w-20" />
      </div>
      <Skeleton className="mt-4 h-5 w-3/4" />
      <SkeletonText lines={3} className="mt-3" />
      <Skeleton className="mt-5 h-24 w-full" />
    </div>
  );
}

/** The dashboard's shape while it loads. */
export function TodaySkeleton() {
  return (
    <main aria-busy="true" aria-label="Loading your dashboard" className="page-x mx-auto w-full max-w-page flex-1 py-8 sm:py-10">
      <div className="max-w-3xl">
        <Skeleton className="h-4 w-40" />
        <Skeleton className="mt-3 h-9 w-full max-w-xl" />
        <Skeleton className="mt-3 h-5 w-2/3" />
      </div>
      <div className="mt-8 grid gap-10 lg:grid-cols-[minmax(0,1fr)_20rem] xl:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="min-w-0 space-y-4">
          <Skeleton className="h-7 w-48" />
          <Skeleton className="h-4 w-80 max-w-full" />
          <CardSkeleton />
          <CardSkeleton />
        </div>
        <div className="space-y-6">
          <div className="rounded-lg border border-line bg-surface p-5">
            <Skeleton className="h-5 w-32" />
            <SkeletonText lines={4} className="mt-4" />
            <Skeleton className="mt-5 h-9 w-full" />
          </div>
          <div className="rounded-lg border border-line bg-surface p-5">
            <Skeleton className="h-5 w-28" />
            <Skeleton className="mt-4 h-20 w-full" />
          </div>
        </div>
      </div>
    </main>
  );
}
