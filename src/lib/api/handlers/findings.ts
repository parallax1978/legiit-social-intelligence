import "server-only";
import { getFeedItem, listFeed } from "@/lib/feed/listing";
import { ResearchError } from "@/lib/research/errors";
import { endpoint } from "../http";
import { visibleTopic } from "../library";
import { toApiFinding } from "../mappers";
import { OPS } from "../spec";

/** GET /feed — current findings for the followed topics (or one visible topic), newest confirmation first. */
export const getFeed = endpoint(OPS.getFeed, async ({ actor, query, now }) => {
  const topicId = query.topic ? (await visibleTopic(actor, query.topic)).id : undefined;
  const page = await listFeed(actor, { topicId, kinds: query.kind, since: query.since, limit: query.limit, cursor: query.cursor ?? null }, { now });
  return { status: 200, body: { data: page.items.map(toApiFinding), next_cursor: page.nextCursor } };
});

/** GET /findings/{id} — one finding with its evidence, if its topic is followed or public. */
export const getFinding = endpoint(OPS.getFinding, async ({ actor, params, now }) => {
  const finding = await getFeedItem(actor, (params.id ?? "").trim().toLowerCase(), { now });
  if (!finding) throw new ResearchError("not_found", "We couldn't find that finding.");
  return { status: 200, body: toApiFinding(finding) };
});
