import { afterEach, expect, it, vi } from "vitest";
import edge from "../edge/events-worker";
import { EVENTS_EDGE_EXPIRY, EVENTS_EDGE_FILL } from "../src/events/edge-cache-policy";

const origin = "https://togetherweown.com";
const url = `${origin}/events`;
const now = 1_800_000_000_000;

function fixture() {
  vi.spyOn(Date, "now").mockReturnValue(now);
  let stored: Response | undefined;
  const cache = {
    match: vi.fn(async () => stored?.clone()),
    put: vi.fn(async (_key: Request, response: Response) => {
      stored = response;
    }),
  };
  vi.stubGlobal("caches", { open: async () => cache });
  const fetch = vi.fn(
    async (_request: Request) =>
      new Response("<!doctype html><title>Events</title>", {
        headers: {
          "content-type": "text/html",
          "x-two-renderer": "kit",
          vary: "Cookie, X-Two-Island",
          [EVENTS_EDGE_EXPIRY]: String(now + 60_000),
        },
      }),
  );
  const env = {
    APP_URL: origin,
    CF_VERSION_METADATA: { id: "403e6592-3793-47e1-a17d-dc806c953479" },
    ORIGIN: { fetch } as unknown as Fetcher,
  };
  return {
    cache,
    fetch,
    visit: (init?: RequestInit) =>
      edge.fetch(new Request(url, init), env, {
        waitUntil: (work) => {
          void work;
        },
      }),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("keeps warm entries guest-only, bounded by expiry and free of response cookies", async () => {
  const { visit, fetch, cache } = fixture();
  expect((await visit()).headers.get("x-two-events-cache")).toBe("MISS");
  expect(fetch.mock.calls[0]?.[0].headers.get(EVENTS_EDGE_FILL)).toBe("1");
  const hit = await visit({ headers: { "cf-ray": "bbbbbbbbbbbbbbbb-AMS" } });
  expect(hit.headers.get("x-two-events-cache")).toBe("HIT");
  expect(hit.headers.get("x-request-id")).toBe("bbbbbbbbbbbbbbbb-AMS");
  expect(hit.headers.has(EVENTS_EDGE_EXPIRY)).toBe(false);
  for (const header of [
    "cookie",
    "authorization",
    "x-two-island",
    "cloudflare-workers-version-overrides",
  ]) {
    expect(
      (await visit({ headers: { [header]: "fixture" } })).headers.has("x-two-events-cache"),
    ).toBe(false);
  }
  vi.mocked(Date.now).mockReturnValue(now + 60_000);
  expect((await visit()).headers.has("x-two-events-cache")).toBe(false);
  expect(cache.put).toHaveBeenCalledTimes(1);
  vi.mocked(Date.now).mockReturnValue(now);
  cache.match.mockResolvedValueOnce(undefined);
  const response = await fetch(new Request(url));
  response.headers.set("set-cookie", "notice=1");
  fetch.mockResolvedValueOnce(response);
  const served = await visit();
  expect(served.headers.has(EVENTS_EDGE_EXPIRY)).toBe(false);
  expect(served.headers.get("set-cookie")).toBe("notice=1");
  expect(cache.put).toHaveBeenCalledTimes(1);
});
