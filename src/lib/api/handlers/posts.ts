import "server-only";
import type { Classification } from "@/lib/intel/types";
import { ResearchError } from "@/lib/research/errors";
import { getPolicy } from "@/lib/settings/store";
import { endpoint } from "../http";
import { getLibraryPost, searchLibrary } from "../library";
import type { POST_CLASS_PARAMS } from "../schemas";
import { OPS } from "../spec";

const CLASS_BY_PARAM: Record<(typeof POST_CLASS_PARAMS)[number], Classification> = {
  breakout: "verified_outlier",
  high_performer: "high_performer",
  emerging: "emerging",
  discussion: "discussion",
};

/** GET /posts — search the library of measured posts, strongest first. */
export const searchPosts = endpoint(OPS.searchPosts, async ({ actor, query }) => {
  const page = await searchLibrary(
    actor,
    {
      q: query.q,
      topic: query.topic,
      classes: query.class?.map((name) => CLASS_BY_PARAM[name]),
      since: query.since,
      limit: query.limit ?? 20,
      cursor: query.cursor,
    },
    { policy: await getPolicy() },
  );
  return { status: 200, body: { data: page.items, next_cursor: page.nextCursor } };
});

/** GET /posts/{id} — one post (library id or X post id) with its class and observation history. */
export const getPost = endpoint(OPS.getPost, async ({ params, now }) => {
  const post = await getLibraryPost(params.id ?? "", { policy: await getPolicy(), now });
  if (!post) throw new ResearchError("not_found", "We couldn't find that post.");
  return { status: 200, body: post };
});
