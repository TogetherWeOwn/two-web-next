import { expect, it } from "vitest";
import site from "./helpers/site-app";
import { env, EVENT_KEY } from "./helpers/member-data";

const event = `/events/${EVENT_KEY}`;
const form = `/e/${EVENT_KEY}/rsvp`;

it.each([
  [undefined, undefined, "kit", "kit"],
  [undefined, "false", null, "kit"],
  ["false", undefined, null, null],
  ["true", undefined, "kit", "kit"],
  ["false", "true", "kit", null],
  ["true", "false", null, "kit"],
] as const)(
  "separates event writes (%s) and RSVP overrides (%s)",
  async (events, rsvp, memberOwner, moderatorOwner) => {
    const bindings = { ...env, KIT_ROUTE_EVENT_WRITES: events, KIT_ROUTE_RSVP_WRITES: rsvp };
    for (const [method, path, status, owner] of [
      ["PUT", `${event}/rsvp`, 401, memberOwner],
      ["DELETE", `${event}/rsvp`, 401, memberOwner],
      ["OPTIONS", `${event}/rsvp`, 405, memberOwner],
      ["PUT", `${event}/%72svp`, 401, memberOwner],
      ["DELETE", `${event}/%72svp`, 401, memberOwner],
      ["HEAD", `${event}/%72svp`, 405, memberOwner],
      ["POST", `${event}/%72svp`, 405, memberOwner],
      ["PUT", "/events/%/rsvp", 401, memberOwner],
      ["DELETE", `${event}/rsvp/`, 404, memberOwner],
      ["PUT", `/${event}/rsvp`, 404, memberOwner],
      ["PUT", `/Events/${EVENT_KEY}/rsvp`, 404, memberOwner],
      ["DELETE", `${event}/rsvp/__data.json`, 404, memberOwner],
      ["POST", form, 303, memberOwner],
      ["POST", `/e/${EVENT_KEY}/%72svp`, 303, memberOwner],
      ["POST", "/e/%/rsvp", 303, memberOwner],
      ["POST", `${form}/`, 404, memberOwner],
      ["GET", form, 404, memberOwner],
      ["OPTIONS", form, 404, memberOwner],
      ["POST", "/events", 401, moderatorOwner],
      ["PATCH", event, 401, moderatorOwner],
      ["POST", `${event}/publish`, 401, moderatorOwner],
      ["POST", "/events/%/publish", 401, moderatorOwner],
      ["POST", `${event}/%72svp-pause`, 401, moderatorOwner],
      ["POST", "/events/", 404, moderatorOwner],
      ["PATCH", `${event}/`, 404, moderatorOwner],
      ["DELETE", event, 404, moderatorOwner],
      ["POST", `${event}/nope`, 404, moderatorOwner],
      ["POST", `${event}/cancel/`, 404, moderatorOwner],
      ["HEAD", `${event}/publish`, 404, moderatorOwner],
      ["PUT", `${event}/duplicate`, 404, moderatorOwner],
      ["PATCH", `${event}/rsvp-pause`, 404, moderatorOwner],
      ["OPTIONS", `${event}/rsvp-reopen`, 404, moderatorOwner],
    ] as const) {
      const label = method + " " + path;
      const response = await site.request(
        env.APP_URL + path,
        { method, headers: { origin: env.APP_URL, accept: "application/json" } },
        bindings,
      );
      expect(response.status, label).toBe(status);
      expect(response.headers.get("x-two-renderer"), label).toBe(owner);
      expect(response.headers.get("set-cookie"), label).toBeNull();
      expect(response.headers.get("allow"), label).toBe(status === 405 ? "PUT, DELETE" : null);
      if (status === 405) expect(response.headers.get("vary"), label).toBe("Accept");
      if (status === 404) {
        expect(response.headers.get("content-type"), label).toContain("text/html");
        expect(response.headers.get("cache-control"), label).toContain("no-store");
      }
      if (method === "HEAD") expect(await response.text(), label).toBe("");
      else if (status === 401 || status === 405) {
        expect(await response.json(), label).toMatchObject({
          error: status === 401 ? "unauthenticated" : "method_not_allowed",
          request_id: response.headers.get("x-request-id"),
        });
      }
    }
  },
);

it.each([undefined, "false"] as const)("checks origin before event misses (%s)", async (flag) => {
  for (const [method, path] of [
    ["PUT", `${event}/%72svp`],
    ["DELETE", `${event}/rsvp/`],
    ["POST", `${event}/nope`],
  ] as const) {
    const response = await site.request(
      path,
      { method, headers: { origin: "https://foreign.example", accept: "application/json" } },
      { ...env, KIT_ROUTE_EVENT_WRITES: flag },
    );
    expect(response.status, path).toBe(403);
    expect(response.headers.get("x-two-renderer"), path).toBe(flag === "false" ? null : "kit");
    expect(response.headers.get("vary"), path).toBe("Accept");
    expect(await response.json(), path).toMatchObject({ error: "cross_origin" });
  }
});

it.each(["%2572svp", "%2Frsvp", "rsvp%3F", "rsvp%ZZ"])(
  "never treats %s as the RSVP action",
  async (action) => {
    const response = await site.request(
      `${event}/${action}`,
      { method: "PUT", headers: { origin: env.APP_URL } },
      env,
    );
    expect(response.status).toBe(404);
    expect(response.headers.get("allow")).toBeNull();
  },
);

it("checks assets before the branded GET miss and never serves one for a write", async () => {
  const methods: string[] = [];
  const ASSETS = {
    async fetch(input: RequestInfo | URL) {
      methods.push(new Request(input).method);
      return new Response("asset");
    },
  };
  const bindings = { ...env, ASSETS };
  const read = await site.request(form, {}, bindings);
  expect(read.status).toBe(200);
  expect(await read.text()).toBe("asset");
  const write = await site.request(
    form,
    { method: "PUT", headers: { origin: env.APP_URL } },
    bindings,
  );
  expect(write.status).toBe(404);
  expect(methods).toEqual(["GET"]);
});
