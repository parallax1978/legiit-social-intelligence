"use client";

import { Avatar } from "@/components/ui/Basics";
import { Menu, MenuLabel, MenuLink, MenuSeparator } from "@/components/ui/Menu";
import { ThemeChoice } from "@/components/ui/Small";

/**
 * The account menu in the top bar: secondary destinations, theme and sign-out.
 * `signOut` is a server action supplied by the page shell.
 */
export function AccountMenu({
  name,
  email,
  isAdmin,
  signOut,
}: {
  name: string | null;
  email: string | null;
  isAdmin: boolean;
  signOut: () => Promise<void>;
}) {
  return (
    <Menu label="Account menu" trigger={<Avatar name={name ?? email} />} triggerClassName="rounded-full">
      <div className="px-2.5 pb-2 pt-1.5">
        <p className="truncate text-[0.9375rem] font-semibold text-fg">{name ?? "Your account"}</p>
        {email ? <p className="truncate text-small text-muted">{email}</p> : null}
      </div>
      <MenuSeparator />
      <MenuLink href="/watchlists">Watchlists</MenuLink>
      <MenuLink href="/rankings">Creator rankings</MenuLink>
      <MenuLink href="/referrals">Invite friends</MenuLink>
      <MenuLink href="/developers">API and integrations</MenuLink>
      <MenuLink href="/settings">Settings</MenuLink>
      {isAdmin ? (
        <>
          <MenuSeparator />
          <MenuLink href="/admin">Operator console</MenuLink>
        </>
      ) : null}
      <MenuSeparator />
      <MenuLabel>Appearance</MenuLabel>
      <div className="px-2.5 pb-2">
        <ThemeChoice />
      </div>
      <MenuSeparator />
      <form action={signOut}>
        <button
          type="submit"
          role="menuitem"
          className="flex w-full items-center rounded-sm px-2.5 py-2 text-left text-[0.9375rem] text-fg hover:bg-[color-mix(in_srgb,var(--text)_6%,transparent)]"
        >
          Sign out
        </button>
      </form>
    </Menu>
  );
}
