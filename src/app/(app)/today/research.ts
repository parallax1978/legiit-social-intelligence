import "server-only";
import type { Actor } from "@/lib/auth/actor";
import { getFinding } from "@/lib/feed/store";
import { createDraft, getDraft } from "@/lib/research/content";
import { ResearchError } from "@/lib/research/errors";
import { startResearch } from "@/lib/research/sessions";
import type { DraftView } from "@/lib/research/views";
import { draftKindFor, draftRequest, stripRefs } from "@/components/today/wording";

/**
 * The dashboard's hand-over to the research and content services: "Ask anything" starts research
 * exactly as the Research workspace does, and "Draft this" asks for content built on a finding.
 * Every rule (allowances, verification, pauses, originality, figures) is applied by those services.
 */

/** A briefing idea's own wording, when a draft starts from one. */
export type IdeaInput = { title: string; summary: string | null; hook: string | null; format: string | null };

export async function askQuestion(actor: Actor, question: string): Promise<{ sessionId: string }> {
  const started = await startResearch(actor, { question, origin: "app" });
  return { sessionId: started.sessionId };
}

export async function draftFromFinding(actor: Actor, findingId: string, idea: IdeaInput | null): Promise<{ draftId: string }> {
  if (idea) {
    const kind = draftKindFor(idea.format);
    return createDraft(actor, { kind, platform: "x", request: draftRequest(idea, kind), findingId });
  }
  const finding = await getFinding(findingId);
  if (!finding) throw new ResearchError("not_found", "This idea is no longer available. Choose another one from your dashboard.");
  const body = finding.body;
  if (body.kind === "opportunity") {
    const kind = draftKindFor(body.format);
    const request = draftRequest({ title: stripRefs(finding.title), hook: body.hook, format: body.format, audience: body.audience, angle: body.original_angle }, kind);
    return createDraft(actor, { kind, platform: "x", request, findingId: finding.id });
  }
  return createDraft(actor, { kind: "post", platform: "x", request: draftRequest({ title: stripRefs(finding.title) }, "post"), findingId: finding.id });
}

export async function readDraft(actor: Actor, draftId: string): Promise<DraftView | null> {
  return getDraft(actor, draftId);
}
