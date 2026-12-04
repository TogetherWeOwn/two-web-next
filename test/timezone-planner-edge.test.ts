import { expect, it } from "vitest";
import { PLANNER_PATH, PLANNER_VARY } from "../src/timezone-planner";
import { renderPlannerWithEdgeCache } from "../src/timezone-planner-edge";

it("shares only the active build and default Central Saturday", async () => {
  const origin = "https://togetherweown.com";
  const request = new Request(`${origin}${PLANNER_PATH}`);
  const entries = new Map<string, Response>();
  const cache = {
    match: async (key: Request) => entries.get(key.url)?.clone(),
    put: async (key: Request, response: Response) => {
      entries.set(key.url, response);
    },
  };
  let now = Date.parse("2027-07-11T04:59:58Z");
  const send = async (version: number) =>
    renderPlannerWithEdgeCache(
      request,
      { id: `${version}1111111-2222-4333-8444-555555555555` },
      () => {},
      async () =>
        new Response("planner", {
          headers: {
            "cache-control": "private, no-store",
            "content-type": "text/html",
            "content-security-policy": "script-src 'self'",
            vary: PLANNER_VARY,
          },
        }),
      async () => cache,
      () => now,
    );
  expect((await send(1)).headers.get("x-two-planner-cache")).toBe("miss");
  const hit = await send(1);
  expect(hit.headers.get("x-two-planner-cache")).toBe("hit");
  expect(hit.headers.get("cache-control")).toBe("private, no-store");
  now += 2000;
  expect((await send(1)).headers.get("x-two-planner-cache")).toBe("miss");
  expect((await send(1)).headers.get("cache-control")).toBe("private, max-age=300");
  expect((await send(2)).headers.get("x-two-planner-cache")).toBe("miss");
});
