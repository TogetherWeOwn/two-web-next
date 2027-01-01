import { expect, it } from "vitest";
import site from "./helpers/site-app";
import { env, EVENT_KEY } from "./helpers/member-data";

const event = `/events/${EVENT_KEY}`;
const form = `/e/${EVENT_KEY}/rsvp`;

it("serves event writes, RSVPs and refusals on Kit", async () => {
  for (const [method, path, status] of [
    ["PUT", `${event}/rsvp`, 401],
    ["DELETE", `${event}/rsvp`, 401],
    ["OPTIONS", `${event}/rsvp`, 405],
    ["PUT", `${event}/%72svp`, 401],
    ["DELETE", `${event}/%72svp`, 401],
    ["HEAD", `${event}/%72svp`, 405],
    ["POST", `${event}/%72svp`, 405],
    ["PUT", "/events/%/rsvp", 401],
    ["DELETE", `${event}/rsvp/`, 404],
    ["PUT", `/${event}/rsvp`, 404],
    ["PUT", `/Events/${EVENT_KEY}/rsvp`, 404],
    ["DELETE", `${event}/rsvp/__data.json`, 404],
    ["POST", form, 303],
    ["POST", `/e/${EVENT_KEY}/%72svp`, 303],
    ["POST", "/e/%/rsvp", 303],
    ["POST", `${form}/`, 404],
    ["GET", form, 404],
    ["OPTIONS", form, 404],
    ["POST", "/events", 401],
    ["PATCH", event, 401],
    ["POST", `${event}/publish`, 401],
    ["POST", "/events/%/publish", 401],
    ["POST", `${event}/%72svp-pause`, 401],
    ["POST", "/events/", 404],
    ["PATCH", `${event}/`, 404],
    ["DELETE", event, 404],
    ["POST", `${event}/nope`, 404],
    ["POST", `${event}/cancel/`, 404],
    ["HEAD", `${event}/publish`, 404],
    ["PUT", `${event}/duplicate`, 404],
    ["PATCH", `${event}/rsvp-pause`, 404],
    ["OPTIONS", `${event}/rsvp-reopen`, 404],
  ] as const) {
    const label = method + " " + path;
    const response = await site.request(
      env.APP_URL + path,
      { method, headers: { origin: env.APP_URL, accept: "application/json" } },
      env,
    );
    expect(response.status, label).toBe(status);
    expect(response.headers.get("x-two-renderer"), label).toBe("kit");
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
});

it("checks origin before event misses", async () => {
  for (const [method, path] of [
    ["PUT", `${event}/%72svp`],
    ["DELETE", `${event}/rsvp/`],
    ["POST", `${event}/nope`],
  ] as const) {
    const response = await site.request(
      path,
      { method, headers: { origin: "https://foreign.example", accept: "application/json" } },
      env,
    );
    expect(response.status, path).toBe(403);
    expect(response.headers.get("x-two-renderer"), path).toBe("kit");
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

it("never serves an asset for RSVP misses or writes", async () => {
  const methods: string[] = [];
  const ASSETS = {
    async fetch(input: RequestInfo | URL) {
      methods.push(new Request(input).method);
      return new Response("asset");
    },
  };
  const bindings = { ...env, ASSETS };
  const read = await site.request(form, {}, bindings);
  expect(read.status).toBe(404);
  expect(await read.text()).toContain("We cannot find that page");
  expect(methods).toEqual([]);
  const asset = await site.request("/styles.css", {}, bindings);
  expect(asset.status).toBe(200);
  expect(await asset.text()).toBe("asset");
  const write = await site.request(
    form,
    { method: "PUT", headers: { origin: env.APP_URL } },
    bindings,
  );
  expect(write.status).toBe(404);
  expect(methods).toEqual(["GET"]);
});
