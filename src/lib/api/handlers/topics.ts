import "server-only";
import { addTopic, listMyTopics, removeTopic } from "@/lib/feed/topics";
import { ResearchError } from "@/lib/research/errors";
import { endpoint } from "../http";
import { toApiTopic, toApiTopicFollowed } from "../mappers";
import { OPS } from "../spec";

/** GET /topics — every topic the account follows, in one page. */
export const listTopics = endpoint(OPS.listTopics, async ({ actor, now }) => {
  const topics = await listMyTopics(actor, { now });
  return { status: 200, body: { data: topics.map(toApiTopic), next_cursor: null } };
});

/**
 * POST /topics { name } — a short subject is followed at once (201, or 200 when already followed);
 * a longer description is turned into topics in the background (202).
 */
export const createTopic = endpoint(OPS.addTopic, async ({ actor, body, now, wake }) => {
  const result = await addTopic(actor, body.name, { now });
  if (result.status === "queued") {
    wake();
    return { status: 202, body: { status: "queued" as const } };
  }
  if (result.research === "started") wake();
  const followed = toApiTopicFollowed(result);
  return result.alreadyFollowing ? { status: 200, body: followed } : { status: 201, body: followed };
});

/** DELETE /topics/{id} — stop following. A topic the account does not follow answers 404. */
export const deleteTopic = endpoint(OPS.removeTopic, async ({ actor, params }) => {
  const id = (params.id ?? "").trim().toLowerCase();
  if (!(await removeTopic(actor, id))) throw new ResearchError("not_found", "You don't follow that topic.");
  return { status: 200, body: { id, deleted: true as const } };
});
