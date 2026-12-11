import type { ReactNode } from "react";
import { SettingsNav } from "@/components/settings/SettingsNav";
import { Page } from "@/components/shell/Frames";

/**
 * Account settings: one title, the sections as tabs, the section below. Static: every section
 * reads the session itself inside its own Suspense boundary (the product frame has already sent
 * signed-out visitors to sign in).
 */
export default function SettingsLayout({ children }: { children: ReactNode }) {
  return (
    <Page title="Settings" description="Your profile, emails, password, developer keys and what you have left today." width="reading">
      <SettingsNav />
      <div className="pt-8">{children}</div>
    </Page>
  );
}
