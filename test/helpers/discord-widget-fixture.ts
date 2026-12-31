import { afterEach, beforeEach, vi } from "vitest";

const widgetEndpoint = /^https:\/\/discord\.com\/api\/v10\/guilds\/\d{10,25}\/widget\.json$/;

export function useDiscordWidgetFixture() {
  beforeEach(() => {
    const fetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");
      if (method === "GET" && widgetEndpoint.test(url)) {
        return Response.json({
          name: "Fixture Discord",
          presence_count: 0,
          channels: [],
          members: [],
        });
      }
      return fetch(input, init);
    });
  });
  afterEach(() => vi.unstubAllGlobals());
}
