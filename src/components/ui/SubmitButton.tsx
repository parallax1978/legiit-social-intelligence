"use client";

import type { ComponentProps } from "react";
import { useFormStatus } from "react-dom";
import { Button } from "./Button";

/** A submit button that shows progress while its form's action is running. */
export function SubmitButton({ children, pending: forced, ...rest }: ComponentProps<typeof Button>) {
  const { pending } = useFormStatus();
  return (
    <Button type="submit" pending={pending || forced} {...rest}>
      {children}
    </Button>
  );
}
