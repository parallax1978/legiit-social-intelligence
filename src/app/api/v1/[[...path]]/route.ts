import { notFoundRoute } from "@/lib/api/http";

/**
 * Any address under /api/v1 that is not an operation of the API (including /api/v1 itself) answers
 * 404 as JSON — never the app's HTML page and never a redirect.
 */
export const GET = notFoundRoute;
export const POST = notFoundRoute;
export const DELETE = notFoundRoute;
export const PUT = notFoundRoute;
export const PATCH = notFoundRoute;
