/**
 * Published xAI prices (docs/notes/XAI_NOTES.md, section 1.2 and 3.3, as of 2026-12-11).
 *
 * The provider normally reports the exact amount it billed (`usage.cost_in_usd_ticks`), and that
 * figure is always preferred. The table below is used ONLY when a response carries token counts but
 * no cost: the result is then stored with cost_source "estimated", never as a measured amount.
 *
 * Pure: no I/O.
 */
import type { UsageSummary } from "./client";

export type TokenPrice = {
  /** USD per 1,000,000 uncached input tokens. */
  input: number;
  /** USD per 1,000,000 cached input tokens. */
  cachedInput: number;
  /** USD per 1,000,000 output tokens (reasoning included). */
  output: number;
};

export type ModelPrice = TokenPrice & {
  /** Rates for ALL tokens of a request whose prompt reaches LONG_CONTEXT_TOKENS. */
  long: TokenPrice;
};

export const LONG_CONTEXT_TOKENS = 200_000;
/** X Search fees, on top of tokens: $5 per 1,000 posts fetched and $10 per 1,000 profiles fetched. */
export const USD_PER_POST_FETCHED = 0.005;
export const USD_PER_USER_FETCHED = 0.01;

const FRONTIER: ModelPrice = { input: 2.0, cachedInput: 0.5, output: 6.0, long: { input: 4.0, cachedInput: 1.0, output: 12.0 } };
const BUILD: ModelPrice = { input: 2.0, cachedInput: 0.3, output: 6.0, long: { input: 4.0, cachedInput: 0.6, output: 12.0 } };
const EFFICIENT: ModelPrice = { input: 1.25, cachedInput: 0.2, output: 2.5, long: { input: 2.5, cachedInput: 0.4, output: 5.0 } };

/** Model id → price. Aliases are listed next to the id they resolve to. */
export const MODEL_PRICES: Readonly<Record<string, ModelPrice>> = {
  "grok-4.7": FRONTIER,
  "grok-4.7-latest": FRONTIER,
  "grok-4.6": FRONTIER,
  "grok-4.6-latest": FRONTIER,
  "grok-4.5": BUILD,
  "grok-4.5-latest": BUILD,
  "grok-build-latest": BUILD,
  "grok-4.3": EFFICIENT,
  "grok-4.3-latest": EFFICIENT,
  "grok-4.20-0309-reasoning": EFFICIENT,
  "grok-4.20": EFFICIENT,
  "grok-4.20-reasoning": EFFICIENT,
  "grok-4.20-0309-non-reasoning": EFFICIENT,
  "grok-4.20-non-reasoning": EFFICIENT,
  "grok-4.20-multi-agent-0309": EFFICIENT,
  "grok-4.20-multi-agent": EFFICIENT,
};

/** Slugs retired on 2026-05-15. Requests naming them run as grok-4.3 and are billed at its prices. */
const RETIRED = /^(grok-4-fast|grok-4-1-fast)(-|$)|^grok-3$|^grok-4-0709$/;

/** The published price of a model, or null for a model this table does not know. */
export function priceFor(model: string): ModelPrice | null {
  const id = model.trim().toLowerCase();
  if (Object.hasOwn(MODEL_PRICES, id)) return MODEL_PRICES[id];
  return RETIRED.test(id) ? EFFICIENT : null;
}

function roundUsd(usd: number): number {
  return Math.round(usd * 1e8) / 1e8; // the ledger column keeps eight decimal places
}

/**
 * Estimate what a request cost from its token counts and the items its searches fetched.
 * Returns null when no honest estimate is possible: an unknown model, or no token counts.
 */
export function estimateCostUsd(model: string, usage: UsageSummary): number | null {
  const price = priceFor(model);
  if (!price || usage.inputTokens === null || usage.outputTokens === null) return null;

  const input = usage.inputTokens;
  const cached = Math.min(usage.cachedInputTokens ?? 0, input);
  // Current responses count reasoning inside output_tokens; the API reference example counts it
  // separately. `total - input` is the billable output under both conventions.
  const output = usage.totalTokens === null ? usage.outputTokens : Math.max(usage.outputTokens, usage.totalTokens - input);

  // Input tokens of a request that used tools are summed over every internal step, so a large total
  // does not mean one prompt reached the long-context threshold. Without tools it does.
  const usedTools = (usage.serverToolCalls ?? 0) > 0 || (usage.searchCalls ?? 0) > 0 || (usage.postsFetched ?? 0) > 0 || (usage.usersFetched ?? 0) > 0;
  const rate: TokenPrice = !usedTools && input >= LONG_CONTEXT_TOKENS ? price.long : price;

  const tokens = ((input - cached) * rate.input + cached * rate.cachedInput + output * rate.output) / 1_000_000;
  const fees = (usage.postsFetched ?? 0) * USD_PER_POST_FETCHED + (usage.usersFetched ?? 0) * USD_PER_USER_FETCHED;
  return roundUsd(tokens + fees);
}

export type CostSource = "provider_reported" | "estimated" | "unknown";

export type ResolvedCost = {
  /** Null when nothing is known about what the request cost. */
  costUsd: number | null;
  /** The provider's exact figure, when it reported one. */
  costTicks: number | null;
  costSource: CostSource;
};

/** The provider's own figure when there is one; otherwise an estimate; otherwise unknown. */
export function resolveCost(model: string, usage: UsageSummary | null): ResolvedCost {
  if (!usage) return { costUsd: null, costTicks: null, costSource: "unknown" };
  if (usage.costTicks !== null) {
    return { costUsd: roundUsd(usage.costTicks / 10_000_000_000), costTicks: usage.costTicks, costSource: "provider_reported" };
  }
  const estimate = estimateCostUsd(model, usage);
  return estimate === null ? { costUsd: null, costTicks: null, costSource: "unknown" } : { costUsd: estimate, costTicks: null, costSource: "estimated" };
}
