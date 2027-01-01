// route-inventory: GET /tools/timezone-planner
import { describe, expect, it } from "vitest";
import { env } from "./helpers/member-data";
import site from "./helpers/site-app";

describe.each([
  ["/tools/crossplay%2Dchecker", "?q=helldivers", 'value="helldivers"'],
  ["/tools/timezone%2Dplanner", "?region=japan&region=india&date=2030-05-04", 'value="2030-05-04"'],
  ["/tools/game%2Dpicker", "?platforms=crossplay&size=4&game=fortnite", "<h1>Game Picker</h1>"],
])("serves shared %s links directly through Kit", (path, query, selection) => {
  it.each(["GET", "HEAD"])("%s preserves the page and cache policy", async (method) => {
    const canonical = await site.request(decodeURI(path) + query, { method }, env);
    const response = await site.request(path + query, { method }, env);
    expect(canonical.status).toBe(200);
    expect(response.status).toBe(200);
    expect(response.headers.get("x-two-renderer")).toBe("kit");
    expect(response.headers.has("set-cookie")).toBe(false);
    for (const name of ["content-type", "cache-control", "vary"]) {
      expect(response.headers.get(name)).toBe(canonical.headers.get(name));
    }
    const body = await response.text();
    if (method === "HEAD") expect(body).toBe("");
    else expect(body).toContain(selection);
  });
});

it.each([
  "/tools/crossplay%252Dchecker",
  "/tools/timezone%2Fplanner",
  "/tools%2Ftimezone-planner",
  "/tools/timezone%3Fplanner",
  "/tools/timezone%23planner",
  "/tools/crossplay%GGchecker",
  "/tools/%E0%A4%A",
  "/tools/timezone%2Dplanner/",
  "/tools/timezone%2Dplanner/__data.json",
  "/tools/game%252Dpicker",
  "/tools/unknown%2Dtool",
])("keeps %s outside the shared tool pages", async (path) => {
  const response = await site.request(path, {}, env);
  expect(response.status).toBe(404);
});
