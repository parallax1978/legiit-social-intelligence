import type { Metadata } from "next";
import { Suspense, type ReactNode } from "react";
import { AccountSlot, AccountSlotFallback, PageFallback, SignedInGate } from "@/components/shell/AppGate";
import { AppFrame } from "@/components/shell/Frames";

/**
 * The signed-in product. The frame (brand, navigation) is static and prerenders; the account menu
 * and every page below stream in after the session check in `SignedInGate`, which sends signed-out
 * visitors to sign in (and back here afterwards) and accounts without a password to choose one.
 * Pages check the session again themselves before reading anything private.
 */
export const metadata: Metadata = {
  robots: { index: false, follow: false },
};

export default function AppLayout({ children }: { children: ReactNode }) {
  return (
    <AppFrame
      account={
        <Suspense fallback={<AccountSlotFallback />}>
          <AccountSlot />
        </Suspense>
      }
    >
      <Suspense fallback={<PageFallback />}>
        <SignedInGate>{children}</SignedInGate>
      </Suspense>
    </AppFrame>
  );
}
