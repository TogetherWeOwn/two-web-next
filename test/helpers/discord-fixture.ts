import { afterEach, beforeEach, vi } from "vitest";

const widgetEndpoint = /^https:\/\/discord\.com\/api\/v10\/guilds\/\d{10,25}\/widget\.json$/;
const scheduledEventsEndpoint = /^https:\/\/discord\.com\/api\/v10\/guilds\/\d+\/scheduled-events$/;
const memberEndpoint = /^https:\/\/discord\.com\/api\/v10\/guilds\/\d+\/members\/\d+$/;

export function useDiscordFixtures({
  scheduledEvents = false,
  unavailableMemberLookup = false,
} = {}) {
  beforeEach(() => {
    const fetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");
      if (method === "GET") {
        if (widgetEndpoint.test(url)) {
          return Response.json({
            name: "Fixture Discord",
            presence_count: 0,
            channels: [],
            members: [],
          });
        }
        if (scheduledEvents && scheduledEventsEndpoint.test(url)) return Response.json([]);
        if (unavailableMemberLookup && memberEndpoint.test(url)) {
          throw new TypeError("Synthetic Discord member lookup failure");
        }
      }
      return fetch(input, init);
    });
  });
  afterEach(() => vi.unstubAllGlobals());
}
