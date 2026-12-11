/**
 * Shapes the shared library (`src/lib/corpus`) hands to the rest of the application.
 * Only public content lives here: posts, creators and topics. Types only — no I/O.
 */
import type { Assessment, Baseline, Classification, MediaType, Metrics, PostType } from "@/lib/intel/types";

export type LibraryCreator = {
  id: string;
  handle: string;
  displayName: string | null;
  bio: string | null;
  followers: number | null;
  following: number | null;
  verifiedType: string | null;
  followersObservedAt: Date | null;
  postCount: number;
  qualifiedPostCount: number;
  outlierPostCount: number;
  latestBaselineId: string | null;
  baselineCheckedAt: Date | null;
  isPublic: boolean;
  firstSeenAt: Date;
  lastSeenAt: Date;
};

export type LibraryPost = {
  id: string;
  platform: "x";
  platformPostId: string;
  url: string;
  creatorId: string;
  handle: string;
  displayName: string | null;
  /** The creator's follower count as last observed (may be null). */
  followers: number | null;
  text: string;
  lang: string | null;
  /** Publication time, decoded from the post id. */
  postedAt: Date;
  postType: PostType;
  mediaType: MediaType;
  metrics: Metrics;
  /** When the metrics were last observed. */
  observedAt: Date | null;
  observationCount: number;
  evidence: "provider_reported" | "corroborated";
  classification: Classification | null;
  assessment: Assessment | null;
  assessedAt: Date | null;
  score: number | null;
  firstSeenAt: Date;
};

export type PostAnalysis = {
  postId: string;
  hook: string | null;
  hookType: string | null;
  format: string | null;
  angle: string | null;
  emotion: string | null;
  narrative: string | null;
  contentType: string | null;
  audienceSignal: string | null;
  controversy: number | null;
  isPromotional: boolean | null;
  summary: string | null;
};

export type TopicGuidanceStored = { scope?: string; include?: string[]; exclude?: string[]; queries?: string[] };

export type LibraryTopic = {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  status: "active" | "candidate" | "paused" | "merged";
  origin: "user_demand" | "onboarding" | "discovered" | "admin";
  aliases: string[];
  guidance: TopicGuidanceStored;
  demandScore: number;
  followerCount: number;
  researchCount: number;
  postCount: number;
  qualifiedPostCount: number;
  isPublic: boolean;
  createdAt: Date;
};

export type StoredBaseline = { id: string; creatorId: string; baseline: Baseline };

/** What ingesting one provider response achieved. */
export type IngestResult = {
  /** False when the whole response was discarded (unusable, or mostly invalid). Nothing was stored. */
  stored: boolean;
  discardReason: string | null;
  /** Library ids of every accepted post, in the order returned (existing and new). */
  postIds: string[];
  newPostIds: string[];
  creatorIds: string[];
  newCreatorIds: string[];
  candidates: number;
  accepted: number;
  rejected: number;
  duplicates: number;
  /** Rejection counts by reason (e.g. { not_cited: 3 }). */
  rejections: Record<string, number>;
  /** Accepted posts with their library ids. */
  posts: { id: string; platformPostId: string; creatorId: string; handle: string; isNew: boolean }[];
};
