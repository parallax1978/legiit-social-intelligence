/**
 * Every operator setting, described for the Controls page: a label, one plain line on what it
 * does, and the allowed range — which is read from the policy schema itself, so the console can
 * never offer a value the engines would reject. Also: parsing a section's form into a policy
 * patch, and listing what changes between two policies.
 *
 * Pure: no I/O. Safe to import from client components.
 */
import { z } from "zod";
import { PolicySchema, applyPolicyPatch, type Policy } from "@/lib/settings/policy";
import type { PolicyChange } from "./types";

export type FieldKind = "int" | "number" | "boolean" | "enum" | "text";

export type FieldDescriptor = {
  /** Dotted path inside the policy, also the form input's `name`. */
  path: string;
  label: string;
  /** One plain line: what the setting changes. */
  help: string;
  kind: FieldKind;
  min: number | null;
  max: number | null;
  options: string[] | null;
  /** Unit shown after the input ("minutes", "views" …). */
  unit: string | null;
};

type FieldText = { label: string; help: string; unit?: string };

/* ------------------------------------------------------------------------------------------------
 * Wording
 * ---------------------------------------------------------------------------------------------- */

const DEPTH_TEXT: Record<string, FieldText> = {
  maxRounds: { label: "Search rounds", help: "Most rounds of searching; research stops earlier once the evidence is sufficient. 1 means no second round.", unit: "rounds" },
  firstRoundAngles: { label: "Angles in the first round", help: "Different search approaches tried at the start. More angles find more, and cost more." },
  refinementAngles: { label: "Angles per later round", help: "New search approaches added in each follow-up round when the evidence is thin." },
  maxTurnsPerSearch: { label: "Grok turns per search", help: "How many search-and-think steps Grok may take inside one search request." },
  postsPerSearch: { label: "Posts asked for per search", help: "Upper bound on posts one search request is asked to bring back (billing is per post fetched).", unit: "posts" },
  baselineChecks: { label: "Creator history checks", help: "Creators whose recent posts are read to establish their usual results, needed before a post can be called a Breakout.", unit: "creators" },
  metricChecks: { label: "Missing-number lookups", help: "On-topic posts that may be read again one by one because the search did not show their views.", unit: "posts" },
  confirmReads: { label: "Second checks of featured posts", help: "Featured proven examples read a second time to confirm their numbers before a report shows them. About 3 cents each.", unit: "posts" },
  followerLookups: { label: "Follower-count lookups", help: "Creators of featured posts whose follower counts are looked up (searches never include them). About 3 cents each.", unit: "creators" },
};

const DEPTH_TITLES: Record<string, string> = {
  quick: "Quick research",
  standard: "Standard research",
  deep: "Deep research",
  background: "Background sweeps",
};

const TEXT: Record<string, FieldText> = {
  "models.planner": { label: "Planner model", help: "Understands the question and designs and revises the search strategy." },
  "models.search": { label: "Search model", help: "Runs the live X searches (billed per post fetched)." },
  "models.relevance": { label: "Relevance model", help: "Judges in bulk whether posts are really on topic. No searching." },
  "models.synthesis": { label: "Report model", help: "Writes the final analysis and recommendations from the evidence code selected." },
  "models.writer": { label: "Content model", help: "Writes original content drafts from research." },
  "models.light": { label: "Light model", help: "Small routing and labelling tasks." },

  "research.defaultDepth": { label: "Default depth", help: "Depth used when a customer does not choose one." },

  "sources.requireCitations": { label: "Require citations", help: "A post is stored only when it appears in Grok's own citation list. Turning this off lets unverifiable posts in." },
  "sources.minRelevance": { label: "Minimum relevance", help: "How on-topic (0 to 1) a post must be to count for a question." },
  "sources.targetExamples": { label: "Proven examples wanted", help: "Breakouts and High performers a report should rest on before research may stop early.", unit: "posts" },
  "sources.targetIndependentCreators": { label: "…from at least this many creators", help: "Proven examples must come from this many different creators before research may stop early.", unit: "creators" },
  "sources.patternMinCreators": { label: "Creators needed for a pattern", help: "A hook or format is called a pattern only when this many independent creators show it.", unit: "creators" },
  "sources.signalMinCreators": { label: "Creators needed for an early signal", help: "A subject is called an emerging signal only when this many independent creators post about it.", unit: "creators" },
  "sources.trendMinCreators": { label: "Creators needed for a trend", help: "A demonstrated trend needs this many independent creators plus measured growth.", unit: "creators" },
  "sources.maxExamplesPerCreator": { label: "Examples per creator", help: "Most featured examples from any single creator, so one account cannot dominate a report.", unit: "posts" },

  "qualification.minMeaningfulViews": { label: "Minimum meaningful reach", help: "A settled post below this many views is never shown as an example of anything.", unit: "views" },
  "qualification.floorNicheFraction": { label: "Niche-adjusted floor", help: "The reach floor also rises with the subject: this fraction of the subject's typical views." },
  "qualification.highPerformerPercentile": { label: "High performer threshold", help: "A post must beat this share of the posts measured on its subject to be a High performer (0.75 = top quarter)." },
  "qualification.outlierMinRatio": { label: "Breakout multiple", help: "A Breakout needs at least this many times the creator's usual views.", unit: "×" },
  "qualification.outlierMinZ": { label: "Breakout strength", help: "…and must stand this many robust standard deviations above the creator's usual results." },
  "qualification.strongOutlierRatio": { label: "Exceptional breakout multiple", help: "From this multiple of the creator's usual a Breakout is described as exceptional.", unit: "×" },
  "qualification.typicalMaxRatio": { label: "Normal-for-this-account multiple", help: "Below this multiple of the creator's usual, a post is described as normal for that account.", unit: "×" },
  "qualification.largeAccountFollowers": { label: "Established account size", help: "Accounts at or above this many followers are treated as established.", unit: "followers" },
  "qualification.smallAccountFollowers": { label: "Small account size", help: "Accounts below this many followers count as lesser-known creators.", unit: "followers" },
  "qualification.strongReachViews": { label: "Strong reach anywhere", help: "Any post at or above this many views counts as strong reach, however large the subject.", unit: "views" },
  "qualification.emergingMaxAgeHours": { label: "Early-signal age limit", help: "Only posts younger than this can be an early signal (Emerging).", unit: "hours" },
  "qualification.emergingMinFollowerReach": { label: "Early-signal reach multiple", help: "Views relative to the author's followers that mark a small account's post as an early signal.", unit: "×" },
  "qualification.discussionMinEngagement": { label: "Discussion minimum", help: "Interactions a relevant post needs to count as audience discussion.", unit: "interactions" },
  "qualification.baselineMinSample": { label: "Posts needed for a creator's usual", help: "Comparable posts required before a creator's usual results are considered reliable.", unit: "posts" },
  "qualification.baselineMinAgeHours": { label: "Settled-post age", help: "Posts must be at least this old to count towards a creator's usual results.", unit: "hours" },
  "qualification.baselineWindowDays": { label: "Creator history window", help: "How far back a creator's usual results look.", unit: "days" },
  "qualification.cohortMinSample": { label: "Posts needed for subject statistics", help: "On-topic posts needed before a subject's own reach statistics outweigh the general prior.", unit: "posts" },
  "qualification.prior.p25": { label: "General prior: 25th percentile", help: "Views of a lower-quarter post on a subject we have not measured yet.", unit: "views" },
  "qualification.prior.p50": { label: "General prior: median", help: "Views of a typical post on a subject we have not measured yet.", unit: "views" },
  "qualification.prior.p75": { label: "General prior: 75th percentile", help: "Views of an upper-quarter post on a subject we have not measured yet.", unit: "views" },
  "qualification.prior.p90": { label: "General prior: 90th percentile", help: "Views of a top-tenth post on a subject we have not measured yet.", unit: "views" },

  "collection.lookbackDays": { label: "Default look-back", help: "How far back \"what is working now\" looks when the question does not say.", unit: "days" },
  "collection.maxPostsPerRun": { label: "Posts per run ceiling", help: "Hard stop on posts fetched by one research run: a cost guard against runaway refinement, not a target.", unit: "posts" },

  "background.topicsPerCycle": { label: "Topics per cycle", help: "Topics swept in each background cycle. 0 stops scheduled sweeps.", unit: "topics" },
  "background.cycleMinutes": { label: "Cycle length", help: "Minutes between background sweep cycles.", unit: "minutes" },
  "background.maxConcurrentSweeps": { label: "Sweeps at once", help: "Background sweeps allowed to run at the same time.", unit: "sweeps" },
  "background.minDemand": { label: "Minimum demand", help: "Topics below this demand score (followers and recent research) are not swept." },

  "discovery.maxNewTopicsPerDay": { label: "New topics per day", help: "Discovered topics the Topic Explorer may activate each day.", unit: "topics" },
  "discovery.baselinesPerSweep": { label: "Creator histories per sweep", help: "Creator usual-result checks the Creator Profiler may run in one sweep.", unit: "creators" },
  "discovery.relatedTopicsPerSweep": { label: "Related topics per sweep", help: "Neighbouring subjects recorded (as candidates) from one sweep.", unit: "topics" },

  "metrics.refreshPostsPerCycle": { label: "Posts re-checked per cycle", help: "Promising recent posts the Metrics Refresher reads again each run, so growth is measured.", unit: "posts" },
  "metrics.refreshMaxAgeDays": { label: "Re-check age limit", help: "Posts older than this are no longer re-checked.", unit: "days" },
  "metrics.refreshMinIntervalMinutes": { label: "Minimum gap between checks", help: "Minutes that must pass between two checks of the same post.", unit: "minutes" },

  "cache.libraryFreshHours": { label: "Library freshness", help: "Stored posts observed within this many hours count as fresh evidence and are reused.", unit: "hours" },
  "cache.searchReuseHours": { label: "Search reuse window", help: "An equivalent search is answered from earlier results instead of being paid for again within this many hours. 0 turns reuse off.", unit: "hours" },
  "cache.baselineFreshDays": { label: "Creator history freshness", help: "A creator's usual results are reused for this many days before being checked again.", unit: "days" },
  "cache.profileFreshDays": { label: "Profile freshness", help: "Follower counts and profiles are reused for this many days.", unit: "days" },
  "cache.gradeFreshHours": { label: "Creator report reuse", help: "A finished creator report is handed out again instead of rebuilt within this many hours.", unit: "hours" },

  "usage.signupsOpen": { label: "Sign-ups open", help: "When off, nobody new can create an account. Existing customers are unaffected." },
  "usage.researchPerDay": { label: "Research per day", help: "Research runs each customer may start per UTC day (before referral bonuses).", unit: "runs" },
  "usage.deepResearchPerDay": { label: "Deep research per day", help: "Of those, how many may be deep research.", unit: "runs" },
  "usage.followUpsPerDay": { label: "Follow-up questions per day", help: "Follow-up questions per customer per day.", unit: "questions" },
  "usage.gradesPerDay": { label: "Creator reports per day", help: "Creator reports per customer per day.", unit: "reports" },
  "usage.draftsPerDay": { label: "Drafts per day", help: "Content drafts per customer per day.", unit: "drafts" },
  "usage.anonGradesPerDay": { label: "Visitor creator reports per day", help: "Creator reports a visitor without an account may request per day (per network address).", unit: "reports" },
  "usage.apiRequestsPerMinute": { label: "API requests per minute", help: "Requests per minute allowed for each API key.", unit: "requests" },
  "usage.apiResearchPerDay": { label: "API research per day", help: "Research runs started through the API or MCP per customer per day.", unit: "runs" },
  "usage.referralBonusResearch": { label: "Referral bonus", help: "Extra research runs per day for each referred customer who confirmed their email (capped).", unit: "runs" },
  "usage.maxConcurrentRunsPerUser": { label: "Research at once per customer", help: "Research runs one customer may have in progress at the same time.", unit: "runs" },
  "usage.signupsPerIpPerHour": { label: "Sign-ups per address per hour", help: "Accounts that may be created from one network address per hour.", unit: "sign-ups" },

  "queue.maxRunningJobs": { label: "Jobs running at once", help: "Jobs allowed to run at the same time across the whole system (all workers together).", unit: "jobs" },
  "queue.workerBatch": { label: "Jobs per worker", help: "Jobs one worker invocation runs side by side.", unit: "jobs" },

  "email.digestHourUtc": { label: "Digest hour (UTC)", help: "Hour of the day, in UTC, when daily and weekly email digests are sent.", unit: "h" },
  "email.alertsPerDay": { label: "Content alerts per day", help: "Most content alerts one customer receives per day.", unit: "alerts" },
};

/* ------------------------------------------------------------------------------------------------
 * Sections
 * ---------------------------------------------------------------------------------------------- */

export type PolicySectionKey =
  | "models"
  | "research"
  | "depth.quick"
  | "depth.standard"
  | "depth.deep"
  | "depth.background"
  | "sources"
  | "qualification"
  | "collection"
  | "background"
  | "discovery"
  | "metrics"
  | "cache"
  | "usage"
  | "queue"
  | "email";

export type PolicySection = { key: PolicySectionKey; title: string; description: string; fields: FieldDescriptor[] };

const DEPTH_FIELDS = Object.keys(DEPTH_TEXT);

function depthSection(name: "quick" | "standard" | "deep" | "background"): { key: PolicySectionKey; title: string; description: string; paths: string[] } {
  return {
    key: `depth.${name}` as PolicySectionKey,
    title: DEPTH_TITLES[name],
    description:
      name === "background"
        ? "How hard each background topic sweep works. Multiplied by the number of topics swept, this is the biggest lever on background spend."
        : `How hard one ${name} research run is allowed to work. Research stops early when the evidence is sufficient.`,
    paths: DEPTH_FIELDS.map((f) => `research.${name}.${f}`),
  };
}

const SECTION_LAYOUT: { key: PolicySectionKey; title: string; description: string; paths: string[] }[] = [
  {
    key: "research",
    title: "Research",
    description: "The depth customers get when they do not choose one.",
    paths: ["research.defaultDepth"],
  },
  depthSection("quick"),
  depthSection("standard"),
  depthSection("deep"),
  depthSection("background"),
  {
    key: "sources",
    title: "Evidence requirements",
    description: "What must be true before something is presented as evidence, and when research has enough.",
    paths: Object.keys(TEXT).filter((p) => p.startsWith("sources.")),
  },
  {
    key: "qualification",
    title: "Performance classes",
    description: "The single qualification engine: when a post is a Breakout, a High performer, Emerging or Discussion. Changes apply to every surface at once.",
    paths: Object.keys(TEXT).filter((p) => p.startsWith("qualification.")),
  },
  {
    key: "collection",
    title: "Collection",
    description: "Look-back window and the per-run cost ceiling.",
    paths: Object.keys(TEXT).filter((p) => p.startsWith("collection.")),
  },
  {
    key: "background",
    title: "Background schedule",
    description: "How many topics are swept, how often and how many at once.",
    paths: Object.keys(TEXT).filter((p) => p.startsWith("background.")),
  },
  {
    key: "discovery",
    title: "Discovery",
    description: "How fast the topic map and creator histories grow.",
    paths: Object.keys(TEXT).filter((p) => p.startsWith("discovery.")),
  },
  {
    key: "metrics",
    title: "Metrics refresh",
    description: "Re-checking promising posts so growth comes from real observations.",
    paths: Object.keys(TEXT).filter((p) => p.startsWith("metrics.")),
  },
  {
    key: "cache",
    title: "Reuse",
    description: "How long stored research is good enough to reuse instead of paying again.",
    paths: Object.keys(TEXT).filter((p) => p.startsWith("cache.")),
  },
  {
    key: "usage",
    title: "Customer allowances",
    description: "Free-plan allowances and abuse controls. Operators have no daily limits.",
    paths: Object.keys(TEXT).filter((p) => p.startsWith("usage.")),
  },
  {
    key: "queue",
    title: "Job queue",
    description: "How much work runs at once.",
    paths: Object.keys(TEXT).filter((p) => p.startsWith("queue.")),
  },
  {
    key: "email",
    title: "Email",
    description: "When digests go out and how many alerts a customer can get.",
    paths: Object.keys(TEXT).filter((p) => p.startsWith("email.")),
  },
  {
    key: "models",
    title: "Models",
    description: "Which Grok model does each kind of work. A model name that xAI does not offer makes that work fail: check the Health page after a change.",
    paths: Object.keys(TEXT).filter((p) => p.startsWith("models.")),
  },
];

/* ------------------------------------------------------------------------------------------------
 * Reading the schema
 * ---------------------------------------------------------------------------------------------- */

function unwrapDefault(schema: z.ZodType): z.ZodType {
  let current: z.ZodType = schema;
  while (current instanceof z.ZodDefault) current = current.def.innerType as z.ZodType;
  return current;
}

/** The schema of one leaf of the policy, or null when the path does not exist. */
export function schemaAt(path: string): z.ZodType | null {
  let current: z.ZodType = PolicySchema;
  for (const segment of path.split(".")) {
    const unwrapped = unwrapDefault(current);
    if (!(unwrapped instanceof z.ZodObject)) return null;
    const shape = unwrapped.shape as Record<string, z.ZodType>;
    const next = shape[segment];
    if (!next) return null;
    current = next;
  }
  return unwrapDefault(current);
}

/** Every leaf path of the policy schema, in schema order. */
export function policyLeafPaths(schema: z.ZodType = PolicySchema, prefix = ""): string[] {
  const unwrapped = unwrapDefault(schema);
  if (!(unwrapped instanceof z.ZodObject)) return prefix ? [prefix] : [];
  const out: string[] = [];
  for (const [key, child] of Object.entries(unwrapped.shape as Record<string, z.ZodType>)) {
    out.push(...policyLeafPaths(child, prefix ? `${prefix}.${key}` : key));
  }
  return out;
}

function textFor(path: string): FieldText | null {
  const direct = TEXT[path];
  if (direct) return direct;
  const depth = /^research\.(quick|standard|deep|background)\.(\w+)$/.exec(path);
  if (depth) return DEPTH_TEXT[depth[2]] ?? null;
  return null;
}

/** The descriptor of one editable setting. Throws for a path that is not a policy leaf. */
export function describeField(path: string): FieldDescriptor {
  const schema = schemaAt(path);
  const text = textFor(path);
  if (!schema || !text) throw new Error(`Unknown policy setting: ${path}`);
  let kind: FieldKind;
  let min: number | null = null;
  let max: number | null = null;
  let options: string[] | null = null;
  if (schema instanceof z.ZodNumber) {
    kind = schema.isInt ? "int" : "number";
    min = Number.isFinite(schema.minValue) ? schema.minValue : null;
    max = Number.isFinite(schema.maxValue) ? schema.maxValue : null;
  } else if (schema instanceof z.ZodBoolean) {
    kind = "boolean";
  } else if (schema instanceof z.ZodEnum) {
    kind = "enum";
    options = (schema.options as readonly (string | number)[]).map(String);
  } else if (schema instanceof z.ZodString) {
    kind = "text";
  } else {
    throw new Error(`Unsupported policy setting type: ${path}`);
  }
  return { path, label: text.label, help: text.help, kind, min, max, options, unit: text.unit ?? null };
}

/** Paths the console deliberately does not offer as form fields (they have their own controls). */
export const NON_FORM_PATHS: readonly string[] = ["preset", "pauses.allPaidBackground", "pauses.allBackground", "pauses.userResearch"];

/** The editable sections of the Controls page, in display order. */
export function policySections(): PolicySection[] {
  return SECTION_LAYOUT.map((s) => ({ key: s.key, title: s.title, description: s.description, fields: s.paths.map(describeField) }));
}

export function isPolicySectionKey(value: unknown): value is PolicySectionKey {
  return typeof value === "string" && SECTION_LAYOUT.some((s) => s.key === value);
}

/** One plain sentence describing a setting's allowed values. */
export function rangeText(field: FieldDescriptor): string {
  if (field.kind === "boolean") return "On or off";
  if (field.kind === "enum") return `One of: ${(field.options ?? []).join(", ")}`;
  if (field.kind === "text") return "A model name offered by xAI";
  const unit = field.unit && field.unit !== "×" && field.unit !== "h" ? ` ${field.unit}` : field.unit === "×" ? "×" : "";
  if (field.min !== null && field.max !== null) return `${fmt(field.min)} to ${fmt(field.max)}${unit}${field.kind === "int" ? ", whole numbers" : ""}`;
  if (field.min !== null) return `At least ${fmt(field.min)}${unit}`;
  if (field.max !== null) return `At most ${fmt(field.max)}${unit}`;
  return field.kind === "int" ? "A whole number" : "A number";
}

function fmt(n: number): string {
  return Math.abs(n) >= 10_000 ? n.toLocaleString("en-US") : String(n);
}

/* ------------------------------------------------------------------------------------------------
 * Values
 * ---------------------------------------------------------------------------------------------- */

export function valueAt(policy: unknown, path: string): unknown {
  let current: unknown = policy;
  for (const segment of path.split(".")) {
    if (typeof current !== "object" || current === null || Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function setAt(target: Record<string, unknown>, path: string, value: unknown): void {
  const segments = path.split(".");
  let current = target;
  for (const segment of segments.slice(0, -1)) {
    const next = current[segment];
    if (typeof next !== "object" || next === null || Array.isArray(next)) current[segment] = {};
    current = current[segment] as Record<string, unknown>;
  }
  current[segments[segments.length - 1]] = value;
}

/** How a value is shown to the operator. */
export function displayValue(value: unknown): string {
  if (typeof value === "boolean") return value ? "On" : "Off";
  if (typeof value === "number") return Number.isInteger(value) ? fmt(value) : String(value);
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "—";
  return JSON.stringify(value);
}

const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$/;

/** Read one field from a submitted form. Returns the value or a plain error. */
export function parseFieldValue(field: FieldDescriptor, raw: string | null): { ok: true; value: unknown } | { ok: false; error: string } {
  if (field.kind === "boolean") return { ok: true, value: raw !== null && raw !== "" && raw !== "off" && raw !== "false" };
  const text = (raw ?? "").trim();
  if (field.kind === "enum") {
    if (!field.options?.includes(text)) return { ok: false, error: `Choose one of: ${(field.options ?? []).join(", ")}.` };
    return { ok: true, value: text };
  }
  if (field.kind === "text") {
    if (!MODEL_NAME.test(text)) return { ok: false, error: "Enter a model name: letters, numbers, dots and dashes, up to 80 characters." };
    return { ok: true, value: text };
  }
  if (text === "") return { ok: false, error: "Enter a value." };
  const normalised = text.replace(/[,_\s]/g, "");
  if (field.kind === "int" && !/^-?\d+$/.test(normalised)) return { ok: false, error: "Enter a whole number." };
  const value = Number(normalised);
  if (!Number.isFinite(value)) return { ok: false, error: "Enter a number." };
  if ((field.min !== null && value < field.min) || (field.max !== null && value > field.max)) {
    return { ok: false, error: `Allowed: ${rangeText(field)}.` };
  }
  return { ok: true, value };
}

type DeepPartial<T> = T extends object ? { [K in keyof T]?: DeepPartial<T[K]> } : T;
export type PolicyPatch = DeepPartial<Policy>;

export type SectionParse = { patch: PolicyPatch; errors: Record<string, string> };

/** Turn one section's submitted form into a policy patch, checking every field against its range. */
export function parseSectionForm(section: PolicySection, get: (name: string) => string | null): SectionParse {
  const patch: Record<string, unknown> = {};
  const errors: Record<string, string> = {};
  for (const field of section.fields) {
    const parsed = parseFieldValue(field, get(field.path));
    if (parsed.ok) setAt(patch, field.path, parsed.value);
    else errors[field.path] = parsed.error;
  }
  return { patch: patch as PolicyPatch, errors };
}

/**
 * Check a patch against the whole policy schema (cross-field rules included) and return the
 * resulting policy, or per-field errors keyed by dotted path.
 */
export function validatePatch(current: Policy, patch: PolicyPatch): { ok: true; policy: Policy } | { ok: false; errors: Record<string, string> } {
  try {
    return { ok: true, policy: applyPolicyPatch(current, patch) };
  } catch (err) {
    if (err instanceof z.ZodError) {
      const errors: Record<string, string> = {};
      for (const issue of err.issues) {
        const path = issue.path.map(String).join(".") || "policy";
        errors[path] ??= "This value is not allowed.";
      }
      return { ok: false, errors };
    }
    throw err;
  }
}

/** Label of any policy path, for change lists. */
export function labelFor(path: string): string {
  const depth = /^research\.(quick|standard|deep|background)\.(\w+)$/.exec(path);
  if (depth) return `${DEPTH_TITLES[depth[1]]}: ${DEPTH_TEXT[depth[2]]?.label ?? depth[2]}`;
  if (path === "pauses.allPaidBackground") return "Pause paid background work";
  if (path === "pauses.allBackground") return "Pause all background work";
  if (path === "pauses.userResearch") return "Pause new customer research";
  if (path === "preset") return "Preset";
  return TEXT[path]?.label ?? path;
}

/**
 * Every setting whose value differs between `from` and `to`, in schema order.
 * `skip` leaves out paths (or whole sections when given a prefix such as "pauses").
 */
export function policyChanges(from: Policy, to: Policy, skip: readonly string[] = ["preset"]): PolicyChange[] {
  const changes: PolicyChange[] = [];
  for (const path of policyLeafPaths()) {
    if (skip.some((s) => path === s || path.startsWith(`${s}.`))) continue;
    const a = valueAt(from, path);
    const b = valueAt(to, path);
    if (Object.is(a, b)) continue;
    changes.push({ path, label: labelFor(path), from: a, to: b });
  }
  return changes;
}

/** Allowed agent schedule, in minutes (5 minutes to one week). */
export const AGENT_INTERVAL_MIN = 5;
export const AGENT_INTERVAL_MAX = 10_080;

export function parseInterval(raw: string | null): { ok: true; value: number } | { ok: false; error: string } {
  const text = (raw ?? "").trim();
  if (!/^\d+$/.test(text)) return { ok: false, error: "Enter whole minutes." };
  const value = Number(text);
  if (value < AGENT_INTERVAL_MIN || value > AGENT_INTERVAL_MAX) return { ok: false, error: `Allowed: ${AGENT_INTERVAL_MIN} to ${AGENT_INTERVAL_MAX.toLocaleString("en-US")} minutes.` };
  return { ok: true, value };
}
