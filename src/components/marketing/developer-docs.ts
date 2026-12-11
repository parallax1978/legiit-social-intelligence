/**
 * The contents of the developer page: every REST endpoint and MCP tool of docs/INTERFACES.md
 * (sections 2 and 3), with an example for each endpoint. Keep it in step with that document; the
 * public-site browser test checks that every endpoint listed there appears on the page.
 *
 * Pure data and string helpers; no I/O.
 */

export type Scope = "read" | "research" | "write" | "none";

export type Endpoint = {
  method: "GET" | "POST" | "DELETE";
  /** Path below the API's base address, with placeholders in braces. */
  path: string;
  /** Query parameters accepted, shown after the path (for example "?kind=&topic=&limit=&cursor="). */
  query?: string;
  scope: Scope;
  summary: string;
  /** Example request: the path with real-looking values, and a JSON body for POST. */
  example: { path: string; body?: Record<string, unknown> };
  /** What a successful answer looks like, in a few words. */
  returns: string;
};

export type EndpointGroup = { id: string; title: string; description?: string; endpoints: Endpoint[] };

export const ENDPOINT_GROUPS: readonly EndpointGroup[] = [
  {
    id: "api-account",
    title: "Your account",
    endpoints: [
      {
        method: "GET",
        path: "/me",
        scope: "read",
        summary: "Your account and what you have left of today's allowances.",
        example: { path: "/me" },
        returns: "Your account and allowances",
      },
    ],
  },
  {
    id: "api-topics",
    title: "Followed topics",
    endpoints: [
      { method: "GET", path: "/topics", scope: "read", summary: "The topics you follow.", example: { path: "/topics" }, returns: "A list of topics" },
      {
        method: "POST",
        path: "/topics",
        scope: "write",
        summary: "Follow a topic, described in your own words.",
        example: { path: "/topics", body: { name: "Cold email for B2B founders" } },
        returns: "The topic you now follow",
      },
      {
        method: "DELETE",
        path: "/topics/{id}",
        scope: "write",
        summary: "Stop following a topic.",
        example: { path: "/topics/3f1c9a52-7d1e-4c0b-9a64-2b8f0e6d1a77" },
        returns: "Confirmation",
      },
    ],
  },
  {
    id: "api-feed",
    title: "Findings",
    description: "The dashboard as data: standout posts, emerging subjects, patterns, audience voices, ideas and creators to watch.",
    endpoints: [
      {
        method: "GET",
        path: "/feed",
        query: "?kind=&topic=&limit=&cursor=",
        scope: "read",
        summary: "Findings for the topics you follow, newest and strongest first.",
        example: { path: "/feed?kind=standout_post&limit=10" },
        returns: "A list of findings",
      },
      {
        method: "GET",
        path: "/findings/{id}",
        scope: "read",
        summary: "One finding with all of its evidence.",
        example: { path: "/findings/8b0e4d2c-51a7-4f3e-b6d9-0c2a7e91f4b3" },
        returns: "A finding",
      },
    ],
  },
  {
    id: "api-posts",
    title: "The library of measured posts",
    endpoints: [
      {
        method: "GET",
        path: "/posts",
        query: "?q=&topic=&class=&since=&limit=&cursor=",
        scope: "read",
        summary: "Search the posts we have measured, by subject, class and date.",
        example: { path: "/posts?q=cold%20email&limit=20" },
        returns: "A list of posts with their numbers",
      },
      {
        method: "GET",
        path: "/posts/{id}",
        scope: "read",
        summary: "One post, how it was classed and every time we measured it.",
        example: { path: "/posts/9d3f2a10-6b4e-4c8d-a1f5-3e7b9c2d0a64" },
        returns: "A post with its measurements",
      },
    ],
  },
  {
    id: "api-research",
    title: "Research",
    description: "Research takes a little while. Starting it answers at once with ids; ask for the result until it is finished.",
    endpoints: [
      {
        method: "POST",
        path: "/research",
        scope: "research",
        summary: "Start research on a question. Depth is quick, standard (the default) or deep.",
        example: { path: "/research", body: { question: "Which hooks are working for B2B founders on X this month?", depth: "standard" } },
        returns: "202 with session_id and run_id",
      },
      { method: "GET", path: "/research", scope: "read", summary: "Your research sessions.", example: { path: "/research" }, returns: "A list of sessions" },
      {
        method: "GET",
        path: "/research/{session_id}",
        scope: "read",
        summary: "One session with its questions, answers and reports.",
        example: { path: "/research/5a8c1e37-2f90-4b6d-8e13-7c4f0a9b2d55" },
        returns: "A session",
      },
      {
        method: "GET",
        path: "/research/runs/{run_id}",
        scope: "read",
        summary: "Where a piece of research has got to, and its report when it is finished.",
        example: { path: "/research/runs/c71b9e04-3d2a-4f86-9b5e-1a0d8c6f3e29" },
        returns: "Status, progress and the report",
      },
      {
        method: "POST",
        path: "/research/{session_id}/messages",
        scope: "research",
        summary: "Ask a follow-up question, or ask for content, inside a session.",
        example: { path: "/research/5a8c1e37-2f90-4b6d-8e13-7c4f0a9b2d55/messages", body: { text: "Which of these hooks work best for a small account?" } },
        returns: "202 with message_id",
      },
      {
        method: "DELETE",
        path: "/research/{session_id}",
        scope: "write",
        summary: "Delete a session.",
        example: { path: "/research/5a8c1e37-2f90-4b6d-8e13-7c4f0a9b2d55" },
        returns: "Confirmation",
      },
      {
        method: "POST",
        path: "/investigate",
        scope: "research",
        summary: "Research one post on X: did it genuinely break out, and why?",
        example: { path: "/investigate", body: { post_url: "https://x.com/name/status/1234567890123456789", question: "Why did this do so well?" } },
        returns: "202 with session_id and run_id",
      },
    ],
  },
  {
    id: "api-creators",
    title: "Creators",
    endpoints: [
      {
        method: "POST",
        path: "/creators/reports",
        scope: "research",
        summary: "Start a report on the public posts of an X account.",
        example: { path: "/creators/reports", body: { handle: "name" } },
        returns: "202 with report_id",
      },
      {
        method: "GET",
        path: "/creators/reports/{id}",
        scope: "read",
        summary: "A creator report's status, and the report when it is finished.",
        example: { path: "/creators/reports/e2a4c6b8-0d1f-4e3a-9c5b-7f8e6d4c2a10" },
        returns: "Status and the report",
      },
      {
        method: "GET",
        path: "/creators/{handle}",
        scope: "read",
        summary: "The latest public summary of a creator, if there is one.",
        example: { path: "/creators/name" },
        returns: "A creator summary",
      },
    ],
  },
  {
    id: "api-saved",
    title: "Saved items",
    endpoints: [
      { method: "GET", path: "/saved", scope: "read", summary: "Everything you have saved.", example: { path: "/saved" }, returns: "A list of saved items" },
      {
        method: "POST",
        path: "/saved",
        scope: "write",
        summary: "Save a post (by link or id), a finding or a research session, with an optional note and tags.",
        example: { path: "/saved", body: { post_url: "https://x.com/name/status/1234567890123456789", note: "Great opening line", tags: ["hooks"] } },
        returns: "The saved item",
      },
      {
        method: "DELETE",
        path: "/saved/{id}",
        scope: "write",
        summary: "Remove a saved item.",
        example: { path: "/saved/1b7d3f59-8a2c-4e6b-b0d4-9f3e5a7c1d82" },
        returns: "Confirmation",
      },
    ],
  },
  {
    id: "api-drafts",
    title: "Drafts",
    description: "Original content written from your research or a finding. It is never a copy of the posts it learned from.",
    endpoints: [
      {
        method: "POST",
        path: "/drafts",
        scope: "research",
        summary: "Write drafts from a research session or a finding: posts, a thread, hooks, angles, video or image concepts, a script or a content calendar.",
        example: { path: "/drafts", body: { session_id: "5a8c1e37-2f90-4b6d-8e13-7c4f0a9b2d55", kind: "hooks", platform: "x", count: 5 } },
        returns: "202 with draft_id",
      },
      { method: "GET", path: "/drafts", scope: "read", summary: "Your drafts.", example: { path: "/drafts" }, returns: "A list of drafts" },
      {
        method: "GET",
        path: "/drafts/{id}",
        scope: "read",
        summary: "One draft and its content.",
        example: { path: "/drafts/a9c3e5f7-1b2d-4c6e-8f0a-3d5b7c9e1f24" },
        returns: "A draft",
      },
    ],
  },
  {
    id: "api-description",
    title: "Description",
    endpoints: [
      {
        method: "GET",
        path: "/openapi.json",
        scope: "none",
        summary: "The full OpenAPI 3.1 description of the API: every field, parameter and answer. No key needed.",
        example: { path: "/openapi.json" },
        returns: "An OpenAPI document",
      },
    ],
  },
];

export type McpTool = { name: string; scope: Scope; summary: string };

export const MCP_TOOLS: readonly McpTool[] = [
  { name: "search_library", scope: "read", summary: "Find measured posts by subject, class and how recent they are." },
  { name: "get_feed", scope: "read", summary: "Current findings for the topics you follow." },
  { name: "start_research", scope: "research", summary: "Start research. Answers at once with ids." },
  { name: "get_research", scope: "read", summary: "Status and, when finished, the report. Can wait up to 50 seconds for it (wait_seconds)." },
  { name: "ask_followup", scope: "research", summary: "Ask a follow-up question inside a research session." },
  { name: "investigate_post", scope: "research", summary: "Research one post on X by its link." },
  { name: "grade_creator", scope: "research", summary: "Start a creator report for a public X account." },
  { name: "get_creator_report", scope: "read", summary: "A creator report's status and result." },
  { name: "save_item", scope: "write", summary: "Save a post, finding or research session." },
  { name: "create_content", scope: "research", summary: "Write original content from a research session or a finding." },
  { name: "get_draft", scope: "read", summary: "Content you asked for." },
  { name: "get_usage", scope: "read", summary: "What you have left of today's allowances." },
];

export const SCOPE_LABEL: Record<Scope, string> = {
  read: "Read",
  research: "Research",
  write: "Write",
  none: "No key",
};

/** A curl command for one endpoint example. `base` is the API's base address; the key is read from $LI_KEY. */
export function curlExample(base: string, endpoint: Endpoint): string {
  const url = `${base}${endpoint.example.path}`;
  const lines: string[] = [];
  const method = endpoint.method === "GET" ? "" : `-X ${endpoint.method} `;
  lines.push(`curl ${method}"${url}"`);
  if (endpoint.scope !== "none") lines.push(`  -H "Authorization: Bearer $LI_KEY"`);
  if (endpoint.example.body) {
    lines.push(`  -H "Content-Type: application/json"`);
    lines.push(`  -d '${JSON.stringify(endpoint.example.body).replace(/'/g, "'\\''")}'`);
  }
  return lines.join(" \\\n");
}
