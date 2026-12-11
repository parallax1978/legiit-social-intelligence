/**
 * The provider layer: the only code in the application that talks to xAI Grok.
 *
 * Application code imports from here (or from "./ops"): the research operations, the key check and
 * probe for the health page, and the ledger helpers. Everything else in this folder is internal.
 */
export * from "./types";

export {
  ops,
  planResearch,
  planRefinement,
  searchPosts,
  fetchTimeline,
  fetchPosts,
  fetchProfile,
  judgeRelevance,
  analysePosts,
  writeReport,
  routeMessage,
  answerFollowUp,
  writeContent,
  resolveTopics,
  analyseLens,
  writeBrief,
  gradeCreator,
  checkProviderKey,
  probe,
} from "./ops";

export { recordCall, recordCallOutcome, fingerprint, searchFingerprint, setLedgerWriter } from "./ledger";
export type { CallRecord, CallStatus, LedgerRow, LedgerWriter } from "./ledger";

export { estimateCostUsd, priceFor, resolveCost } from "./pricing";
export type { CostSource, ModelPrice, ResolvedCost } from "./pricing";

export { XaiError } from "./client";
export type { ReasoningEffort, UsageSummary } from "./client";

export { grokProvider, effortFor, REASONING_EFFORT } from "./grok";
export { fakeProvider, FAKE_MODEL } from "./fake";
