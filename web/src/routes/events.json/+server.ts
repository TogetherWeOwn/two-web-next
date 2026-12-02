import { jsonRead } from "#lib/server/event-reads.ts";
import { KIT_EVENT_COLLECTION_ROUTE } from "../../../../src/events/kit-json-routes";
import { readEventSession } from "../../../../src/events/read-session";
import { eventCollectionJson } from "../../../../src/events/routes-json";

export { trailingSlash } from "#lib/server/event-reads.ts";

export const prerender = false;

export const GET = jsonRead(KIT_EVENT_COLLECTION_ROUTE.path, (input) =>
  eventCollectionJson(input, () =>
    readEventSession(input.req.raw, input.env, input.res.headers, false),
  ),
);
