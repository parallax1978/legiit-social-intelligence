import { EmptyState } from "@/components/ui/Basics";
import { ButtonLink } from "@/components/ui/Button";

/** No public page for this account (or not a valid handle). Says nothing about the account itself. */
export default function CreatorNotFound() {
  return (
    <main className="page-x mx-auto w-full max-w-reading flex-1 py-16">
      <EmptyState
        title="There's no public page for this account"
        action={
          <div className="flex flex-wrap justify-center gap-3">
            <ButtonLink href="/creators" variant="primary">
              Get a creator report
            </ButtonLink>
            <ButtonLink href="/rankings" variant="ghost">
              See the creator rankings
            </ButtonLink>
          </div>
        }
      >
        We only publish pages for accounts that have one. Signed in, you can get a report on any public X account.
      </EmptyState>
    </main>
  );
}
