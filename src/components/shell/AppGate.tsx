import type { ReactNode } from "react";
import { signOutAction } from "@/app/(auth)/actions";
import { ErrorState, Skeleton } from "@/components/ui/Basics";
import { ButtonLink } from "@/components/ui/Button";
import { getSessionState, requireActor } from "@/lib/auth/actor";
import { getProfile } from "@/lib/auth/profile";
import { AccountMenu } from "./AccountMenu";
import { ReloadButton } from "./ReloadButton";

/**
 * The signed-in check of the product frame. Server components only: they read the session.
 *
 * Signed-out visitors go to the sign-in page and come back to the page they asked for; an account
 * that has not chosen its password yet goes to choose one first (both through `requireActor`).
 * When the sign-in service cannot answer right now, the customer is told so instead of being
 * signed out.
 */
export async function SignedInGate({ children }: { children: ReactNode }) {
  const state = await getSessionState();
  if (state.status === "unavailable") return <SessionBusy />;
  // Not signed in, or no password chosen yet: requireActor sends the visitor where they need to go.
  if (state.status !== "signed_in") await requireActor();
  return <>{children}</>;
}

/** The account menu in the top bar. Shows the operator console link to operators only. */
export async function AccountSlot() {
  const state = await getSessionState();
  if (state.status !== "signed_in") return <AccountSlotFallback />;
  const { actor } = state;
  // The name is a nicety: the menu still works when the profile cannot be read.
  const profile = await getProfile(actor).catch(() => null);
  return <AccountMenu name={profile?.display_name ?? null} email={actor.email} isAdmin={actor.isAdmin && actor.emailVerified} signOut={signOutAction} />;
}

export function AccountSlotFallback() {
  return <Skeleton className="size-9 rounded-full" />;
}

export { PageFallback } from "./Fallbacks";

function SessionBusy() {
  return (
    <main className="page-x mx-auto w-full max-w-reading flex-1 py-16">
      <ErrorState
        title="We're busy right now"
        action={
          <div className="flex flex-wrap justify-center gap-3">
            <ReloadButton />
            <ButtonLink href="/" variant="ghost">
              Go to the home page
            </ButtonLink>
          </div>
        }
      >
        We couldn&apos;t confirm that you&apos;re signed in just now. Nothing is lost — please try again in a minute.
      </ErrorState>
    </main>
  );
}
