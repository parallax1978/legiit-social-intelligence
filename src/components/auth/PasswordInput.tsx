"use client";

import { useState, type ComponentProps } from "react";
import { Input } from "@/components/ui/Field";

/**
 * A password field with a "Show" button. Without JavaScript it is an ordinary password field.
 * The button only changes how the field is displayed; nothing is stored or sent.
 */
export function PasswordInput({ id, ...rest }: Omit<ComponentProps<"input">, "type"> & { id: string }) {
  const [visible, setVisible] = useState(false);
  return (
    <div className="relative">
      <Input id={id} type={visible ? "text" : "password"} spellCheck={false} autoCapitalize="none" className="pr-16" {...rest} />
      <button
        type="button"
        onClick={() => setVisible((value) => !value)}
        aria-controls={id}
        aria-pressed={visible}
        aria-label={visible ? "Hide password" : "Show password"}
        className="absolute right-1.5 top-1/2 h-8 -translate-y-1/2 rounded-sm px-2.5 text-small font-medium text-muted hover:bg-[color-mix(in_srgb,var(--text)_6%,transparent)] hover:text-fg"
      >
        {visible ? "Hide" : "Show"}
      </button>
    </div>
  );
}
