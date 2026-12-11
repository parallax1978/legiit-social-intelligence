import { searchPosts } from "@/lib/api/handlers/posts";
import { unsupported } from "@/lib/api/http";

/** GET /api/v1/posts: see src/lib/api/handlers/posts.ts and the OpenAPI document (/api/v1/openapi.json). */
export const GET = searchPosts;

/** Every other method answers 405 as JSON. */
const other = unsupported(["GET"]);
export const POST = other.POST;
export const DELETE = other.DELETE;
export const PUT = other.PUT;
export const PATCH = other.PATCH;
