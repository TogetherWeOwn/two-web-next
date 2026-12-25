import { expect, it } from "vitest";
import site from "./helpers/site-app";
import { env, EVENT_KEY } from "./helpers/member-data";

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
      ["PUT", "/events/" + EVENT_KEY + "/rsvp", 401, memberOwner],
      ["DELETE", "/events/" + EVENT_KEY + "/rsvp", 401, memberOwner],
      ["OPTIONS", "/events/" + EVENT_KEY + "/rsvp", 405, memberOwner],
      ["POST", "/e/" + EVENT_KEY + "/rsvp", 303, memberOwner],
      ["POST", "/events", 401, moderatorOwner],
      ["PATCH", "/events/" + EVENT_KEY, 401, moderatorOwner],
      ["POST", "/events/" + EVENT_KEY + "/publish", 401, moderatorOwner],
    ] as const) {
      const response = await site.request(
        path,
        { method, headers: { origin: env.APP_URL } },
        bindings,
      );
      expect(response.status, method + " " + path).toBe(status);
      expect(response.headers.get("x-two-renderer"), method + " " + path).toBe(owner);
      if (method === "OPTIONS") expect(response.headers.get("allow")).toBe("PUT, DELETE");
    }
  },
);
