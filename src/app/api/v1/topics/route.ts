import { createTopic, listTopics } from "@/lib/api/handlers/topics";
import { unsupported } from "@/lib/api/http";

/** GET and POST /api/v1/topics: see src/lib/api/handlers/topics.ts and the OpenAPI document (/api/v1/openapi.json). */
export const GET = listTopics;
export const POST = createTopic;

/** Every other method answers 405 as JSON. */
const other = unsupported(["GET", "POST"]);
export const DELETE = other.DELETE;
export const PUT = other.PUT;
export const PATCH = other.PATCH;
