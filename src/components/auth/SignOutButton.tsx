import type { ComponentProps } from "react";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { signOutAction } from "@/app/(auth)/actions";

/**
 * A sign-out button: a real form that posts to the sign-out action, so it works without
 * JavaScript and can never be triggered by merely following a link.
 */
export function SignOutButton({ children = "Sign out", ...rest }: Omit<ComponentProps<typeof SubmitButton>, "type">) {
  return (
    <form action={signOutAction}>
      <SubmitButton {...rest}>{children}</SubmitButton>
    </form>
  );
}
