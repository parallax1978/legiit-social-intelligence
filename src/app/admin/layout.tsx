import type { Metadata } from "next";
import { Suspense, type ReactNode } from "react";
import { AdminGate, GateFallback } from "@/components/admin/AdminFrame";

/**
 * The operator console. The layout itself renders nothing console-specific: the frame (and every
 * page below it) appears only after the operator check in `AdminGate`; everyone else gets the
 * ordinary "not found" page. Each page checks again on its own, because layouts and pages render
 * independently.
 */
export const metadata: Metadata = {
  // Neutral on purpose: this metadata is also sent with the "not found" answer to non-operators.
  title: { absolute: "Legiit Intelligence" },
  robots: { index: false, follow: false },
};

export default function AdminLayout({ children }: { children: ReactNode }) {
  return (
    <Suspense fallback={<GateFallback />}>
      <AdminGate>{children}</AdminGate>
    </Suspense>
  );
}
