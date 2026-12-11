"use client";

import { COMPOSE_EVENT, type ComposeRequest } from "./types";

/**
 * Ask the follow-up composer on this page to show a question or a content request, ready to edit
 * and send. Nothing is sent: the customer still presses the button.
 */
export function fillComposer(request: ComposeRequest): void {
  window.dispatchEvent(new CustomEvent<ComposeRequest>(COMPOSE_EVENT, { detail: request }));
}

export function isComposeRequest(value: unknown): value is ComposeRequest {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (v.mode === "ask" || v.mode === "create") && typeof v.text === "string";
}
