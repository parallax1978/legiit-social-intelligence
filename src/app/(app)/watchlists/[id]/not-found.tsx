import { EmptyState } from "@/components/ui/Basics";
import { ButtonLink } from "@/components/ui/Button";

/** The watchlist does not exist, was deleted, or belongs to someone else (all look the same). */
export default function WatchlistNotFound() {
  return (
    <main className="page-x mx-auto w-full max-w-reading flex-1 py-16">
      <EmptyState
        title="We couldn't find that watchlist"
        action={
          <ButtonLink href="/watchlists" variant="primary">
            Go to your watchlists
          </ButtonLink>
        }
      >
        It may have been deleted, or the link is from another account.
      </EmptyState>
    </main>
  );
}
