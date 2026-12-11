/**
 * Every operation of the public REST API: path, method, required key permission, request schemas
 * and the documented responses. The route handlers parse requests with these schemas and the
 * OpenAPI document is generated from this list, so the two cannot drift.
 *
 * Pure: no I/O.
 */
import type { z } from "zod";
import {
  AccountSchema,
  CreatorReportAcceptedSchema,
  CreatorReportBodySchema,
  CreatorReportStatusSchema,
  DeletedSchema,
  DraftAcceptedSchema,
  DraftBodySchema,
  DraftListSchema,
  DraftSchema,
  DraftsQuerySchema,
  EmptyQuerySchema,
  FeedQuerySchema,
  FindingListSchema,
  FindingSchema,
  InvestigateBodySchema,
  LibraryPostDetailSchema,
  LibraryPostListSchema,
  MessageAcceptedSchema,
  MessageBodySchema,
  PostsQuerySchema,
  PublicCreatorSchema,
  ResearchBodySchema,
  ResearchListQuerySchema,
  ResearchStartedSchema,
  RunSchema,
  SavedBodySchema,
  SavedItemSchema,
  SavedListSchema,
  SavedQuerySchema,
  SessionListSchema,
  SessionSchema,
  TopicBodySchema,
  TopicFollowedSchema,
  TopicListSchema,
  TopicQueuedSchema,
} from "./schemas";

export type HttpMethod = "GET" | "POST" | "DELETE";
export type Scope = "read" | "research" | "write";

export type SuccessStatus = 200 | 201 | 202;
export type ResponseSpec = { description: string; schema: z.ZodType };
export type Responses = Partial<Record<SuccessStatus, ResponseSpec>>;

export type Operation<Q extends z.ZodType = z.ZodType, B extends z.ZodType | null = z.ZodType | null, R extends Responses = Responses> = {
  /** Stable operation id (camelCase), also the OpenAPI operationId. */
  id: string;
  method: HttpMethod;
  /** OpenAPI path under /api/v1, with {name} placeholders. */
  path: string;
  /** The key permission the operation needs. */
  scope: Scope;
  tag: string;
  summary: string;
  description?: string;
  /** Path parameters, in order, with descriptions. */
  params?: { name: string; description: string }[];
  query: Q;
  body: B;
  /** Success responses by status. */
  responses: R;
  /** Error statuses this operation can answer besides the ones every operation can (401, 403, 429, 500, 503). */
  errors: (400 | 404 | 409 | 422)[];
};

function op<Q extends z.ZodType, B extends z.ZodType | null, R extends Responses>(spec: Operation<Q, B, R>): Operation<Q, B, R> {
  return spec;
}

/** The success answers an operation may give: one of its documented statuses with a body of that status's schema. */
export type ReplyOf<R extends Responses> = {
  [S in keyof R & SuccessStatus]: R[S] extends { schema: infer T extends z.ZodType } ? { status: S; body: z.output<T> } : never;
}[keyof R & SuccessStatus];

/* ------------------------------------------------------------------------------------------------
 * Operations
 * ---------------------------------------------------------------------------------------------- */

export const OPS = {
  getMe: op({
    id: "getMe",
    method: "GET",
    path: "/me",
    scope: "read",
    tag: "Account",
    summary: "Your account, this key's permissions and today's allowances",
    query: EmptyQuerySchema,
    body: null,
    responses: { 200: { description: "The account.", schema: AccountSchema } },
    errors: [],
  }),

  listTopics: op({
    id: "listTopics",
    method: "GET",
    path: "/topics",
    scope: "read",
    tag: "Topics",
    summary: "The topics you follow",
    query: EmptyQuerySchema,
    body: null,
    responses: { 200: { description: "Every topic you follow, oldest first, in one page.", schema: TopicListSchema } },
    errors: [],
  }),
  addTopic: op({
    id: "addTopic",
    method: "POST",
    path: "/topics",
    scope: "write",
    tag: "Topics",
    summary: "Follow a topic",
    description: "Up to 12 topics, and up to 10 additions a day.",
    query: EmptyQuerySchema,
    body: TopicBodySchema,
    responses: {
      200: { description: "You already followed it; nothing changed.", schema: TopicFollowedSchema },
      201: { description: "You now follow the topic.", schema: TopicFollowedSchema },
      202: { description: "A longer description: it is being turned into topics.", schema: TopicQueuedSchema },
    },
    errors: [400, 422],
  }),
  removeTopic: op({
    id: "removeTopic",
    method: "DELETE",
    path: "/topics/{id}",
    scope: "write",
    tag: "Topics",
    summary: "Stop following a topic",
    params: [{ name: "id", description: "Topic id." }],
    query: EmptyQuerySchema,
    body: null,
    responses: { 200: { description: "You no longer follow it.", schema: DeletedSchema } },
    errors: [404],
  }),

  getFeed: op({
    id: "getFeed",
    method: "GET",
    path: "/feed",
    scope: "read",
    tag: "Findings",
    summary: "Findings for the topics you follow",
    description: "Newest confirmation first. Findings you dismissed in the app are left out.",
    query: FeedQuerySchema,
    body: null,
    responses: { 200: { description: "A page of findings.", schema: FindingListSchema } },
    errors: [400, 404],
  }),
  getFinding: op({
    id: "getFinding",
    method: "GET",
    path: "/findings/{id}",
    scope: "read",
    tag: "Findings",
    summary: "One finding with its evidence",
    params: [{ name: "id", description: "Finding id." }],
    query: EmptyQuerySchema,
    body: null,
    responses: { 200: { description: "The finding.", schema: FindingSchema } },
    errors: [404],
  }),

  searchPosts: op({
    id: "searchPosts",
    method: "GET",
    path: "/posts",
    scope: "read",
    tag: "Posts",
    summary: "Search the library of measured posts",
    description:
      "Strongest first. Only posts we have measured and classed are listed; posts with low reach are never listed. " +
      "`class` filters by class: breakout, high_performer, emerging, discussion.",
    query: PostsQuerySchema,
    body: null,
    responses: { 200: { description: "A page of posts.", schema: LibraryPostListSchema } },
    errors: [400, 404],
  }),
  getPost: op({
    id: "getPost",
    method: "GET",
    path: "/posts/{id}",
    scope: "read",
    tag: "Posts",
    summary: "A post, its class and its observation history",
    params: [{ name: "id", description: "The post's id from GET /posts, or its X post id." }],
    query: EmptyQuerySchema,
    body: null,
    responses: { 200: { description: "The post.", schema: LibraryPostDetailSchema } },
    errors: [404],
  }),

  startResearch: op({
    id: "startResearch",
    method: "POST",
    path: "/research",
    scope: "research",
    tag: "Research",
    summary: "Start research on a question",
    description: "Uses one research from today's allowance (a deep dive also uses a deep dive). Poll the run for progress and the report.",
    query: EmptyQuerySchema,
    body: ResearchBodySchema,
    responses: { 202: { description: "Research has started.", schema: ResearchStartedSchema } },
    errors: [400, 404, 409, 422],
  }),
  listResearch: op({
    id: "listResearch",
    method: "GET",
    path: "/research",
    scope: "read",
    tag: "Research",
    summary: "Your research sessions",
    description: "Most recently active first.",
    query: ResearchListQuerySchema,
    body: null,
    responses: { 200: { description: "A page of sessions.", schema: SessionListSchema } },
    errors: [400],
  }),
  getResearch: op({
    id: "getResearch",
    method: "GET",
    path: "/research/{session_id}",
    scope: "read",
    tag: "Research",
    summary: "A research session with its messages and reports",
    params: [{ name: "session_id", description: "Session id." }],
    query: EmptyQuerySchema,
    body: null,
    responses: { 200: { description: "The session.", schema: SessionSchema } },
    errors: [404],
  }),
  getRun: op({
    id: "getRun",
    method: "GET",
    path: "/research/runs/{run_id}",
    scope: "read",
    tag: "Research",
    summary: "Status, progress and report of one investigation",
    params: [{ name: "run_id", description: "Run id." }],
    query: EmptyQuerySchema,
    body: null,
    responses: { 200: { description: "The investigation.", schema: RunSchema } },
    errors: [404],
  }),
  postMessage: op({
    id: "postMessage",
    method: "POST",
    path: "/research/{session_id}/messages",
    scope: "research",
    tag: "Research",
    summary: "Ask a follow-up question or for content",
    description: "Uses one follow-up from today's allowance. Answered from the evidence already gathered when it can be; otherwise new research is started.",
    params: [{ name: "session_id", description: "Session id." }],
    query: EmptyQuerySchema,
    body: MessageBodySchema,
    responses: { 202: { description: "The message was accepted.", schema: MessageAcceptedSchema } },
    errors: [400, 404, 409, 422],
  }),
  deleteResearch: op({
    id: "deleteResearch",
    method: "DELETE",
    path: "/research/{session_id}",
    scope: "write",
    tag: "Research",
    summary: "Delete a research session",
    params: [{ name: "session_id", description: "Session id." }],
    query: EmptyQuerySchema,
    body: null,
    responses: { 200: { description: "The session was deleted.", schema: DeletedSchema } },
    errors: [404],
  }),
  investigatePost: op({
    id: "investigatePost",
    method: "POST",
    path: "/investigate",
    scope: "research",
    tag: "Research",
    summary: "Research one post on X",
    description: "Starts research on why a post did (or did not) do well. Uses one research from today's allowance.",
    query: EmptyQuerySchema,
    body: InvestigateBodySchema,
    responses: { 202: { description: "Research has started.", schema: ResearchStartedSchema } },
    errors: [400, 409, 422],
  }),

  requestCreatorReport: op({
    id: "requestCreatorReport",
    method: "POST",
    path: "/creators/reports",
    scope: "research",
    tag: "Creators",
    summary: "Ask for a report on a public X account",
    description: "Uses one creator report from today's allowance, unless a recent report on the account can be reused.",
    query: EmptyQuerySchema,
    body: CreatorReportBodySchema,
    responses: { 202: { description: "The report is being prepared (or a recent one was reused).", schema: CreatorReportAcceptedSchema } },
    errors: [400, 422],
  }),
  getCreatorReport: op({
    id: "getCreatorReport",
    method: "GET",
    path: "/creators/reports/{id}",
    scope: "read",
    tag: "Creators",
    summary: "Status and result of a creator report",
    params: [{ name: "id", description: "Report id." }],
    query: EmptyQuerySchema,
    body: null,
    responses: { 200: { description: "The report.", schema: CreatorReportStatusSchema } },
    errors: [404],
  }),
  getCreator: op({
    id: "getCreator",
    method: "GET",
    path: "/creators/{handle}",
    scope: "read",
    tag: "Creators",
    summary: "The latest public summary of a creator, if one exists",
    params: [{ name: "handle", description: "X handle, with or without @." }],
    query: EmptyQuerySchema,
    body: null,
    responses: { 200: { description: "The creator.", schema: PublicCreatorSchema } },
    errors: [404],
  }),

  listSaved: op({
    id: "listSaved",
    method: "GET",
    path: "/saved",
    scope: "read",
    tag: "Saved",
    summary: "Your saved items",
    description: "Most recently saved first. Saved posts carry `class_label`: show that name for the post.",
    query: SavedQuerySchema,
    body: null,
    responses: { 200: { description: "A page of saved items.", schema: SavedListSchema } },
    errors: [400],
  }),
  saveItem: op({
    id: "saveItem",
    method: "POST",
    path: "/saved",
    scope: "write",
    tag: "Saved",
    summary: "Save a post, finding, research session or draft",
    query: EmptyQuerySchema,
    body: SavedBodySchema,
    responses: { 200: { description: "The saved item.", schema: SavedItemSchema } },
    errors: [400, 404, 422],
  }),
  deleteSaved: op({
    id: "deleteSaved",
    method: "DELETE",
    path: "/saved/{id}",
    scope: "write",
    tag: "Saved",
    summary: "Remove a saved item",
    params: [{ name: "id", description: "Saved item id." }],
    query: EmptyQuerySchema,
    body: null,
    responses: { 200: { description: "The item was removed.", schema: DeletedSchema } },
    errors: [404],
  }),

  createDraft: op({
    id: "createDraft",
    method: "POST",
    path: "/drafts",
    scope: "research",
    tag: "Drafts",
    summary: "Generate original content from research or a finding",
    description: "Uses one draft from today's allowance. The session must have a finished report.",
    query: EmptyQuerySchema,
    body: DraftBodySchema,
    responses: { 202: { description: "The draft is being written.", schema: DraftAcceptedSchema } },
    errors: [400, 404, 422],
  }),
  listDrafts: op({
    id: "listDrafts",
    method: "GET",
    path: "/drafts",
    scope: "read",
    tag: "Drafts",
    summary: "Your generated content",
    description: "Newest first.",
    query: DraftsQuerySchema,
    body: null,
    responses: { 200: { description: "A page of drafts.", schema: DraftListSchema } },
    errors: [400],
  }),
  getDraft: op({
    id: "getDraft",
    method: "GET",
    path: "/drafts/{id}",
    scope: "read",
    tag: "Drafts",
    summary: "One draft",
    params: [{ name: "id", description: "Draft id." }],
    query: EmptyQuerySchema,
    body: null,
    responses: { 200: { description: "The draft.", schema: DraftSchema } },
    errors: [404],
  }),
} as const;

export type OperationId = keyof typeof OPS;

export const OPERATIONS: readonly Operation[] = Object.values(OPS);
