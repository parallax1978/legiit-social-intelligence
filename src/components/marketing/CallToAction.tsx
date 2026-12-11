import Link from "next/link";
import { ButtonLink } from "@/components/ui/Button";
import { cn } from "@/lib/ui/cn";
import { Band } from "./MarketingShell";

/**
 * The closing call to action of a public page: one sentence, one primary action, and the sign-in
 * link for people who already have an account.
 */
export function CallToAction({
  title,
  body,
  action = "Create free account",
  href = "/signup",
  className,
}: {
  title: string;
  body?: string;
  action?: string;
  href?: string;
  className?: string;
}) {
  return (
    <Band labelledBy="cta-title" className={cn("border-t border-line py-16 sm:py-24", className)}>
      <div className="mx-auto max-w-2xl text-center">
        <h2 id="cta-title" className="text-title text-fg sm:text-headline">
          {title}
        </h2>
        {body ? <p className="mx-auto mt-4 max-w-xl text-lead text-muted">{body}</p> : null}
        <div className="mt-8 flex flex-col items-center gap-4">
          <ButtonLink href={href} variant="primary" size="lg">
            {action}
          </ButtonLink>
          <p className="text-small text-muted">
            Already have an account?{" "}
            <Link href="/login" className="font-medium text-accent underline-offset-4 hover:underline">
              Sign in
            </Link>
          </p>
        </div>
      </div>
    </Band>
  );
}
