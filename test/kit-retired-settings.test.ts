import { expect, it } from "vitest";
import site from "./helpers/site-app";
import { env, EVENT_KEY } from "./helpers/member-data";

// keep_vars can retain old values across a code deploy. None may change dispatch.
const bindings = {
  ...env,
  ...Object.fromEntries(
    [
      "AUTH",
      "FEEDS",
      "STATIC_TEXT",
      "EVENT_JSON",
      "PUBLIC_API",
      "MCP",
      "EVENT_WRITES",
      "RSVP_WRITES",
      "EVENT_MARKDOWN",
      "SEO",
      "SECURITY_TXT",
      "ADMIN_QUEUE_PREVIEW",
      "PROFILE_WRITES",
      "ADMIN_QUEUE_REDISPATCH",
      "ADMIN_SOURCE_EVIDENCE",
      "AGENT_EVENTS",
    ].map((name) => ["KIT_ROUTE_" + name, "false"]),
  ),
};

it.each([
  ["GET", "/auth/status", 200],
  ["GET", "/ll%6ds.txt", 200],
  ["HEAD", "/robot%73.txt", 200],
  ["HEAD", "/.well-known/security.txt", 200],
  ["GET", "/login", 302],
  ["GET", "/openapi.json", 200],
  ["OPTIONS", "/mcp", 403],
  ["POST", "/api/agent-events", 404],
  ["PUT", `/events/${EVENT_KEY}/%72svp`, 401],
  ["POST", "/events", 401],
  ["POST", "/admin/queue/failed/7/redispatch", 404],
  ["GET", "/admin/queue/failed/7/preview", 404],
  ["GET", "/admin/queue/source-evidence/7", 404],
] as const)("ignores old routing variables on %s %s", async (method, path, status) => {
  const response = await site.request(path, { method, headers: { origin: env.APP_URL } }, bindings);
  expect(response.headers.get("x-two-renderer")).toBe("kit");
  expect(response.status).toBe(status);
  if (method === "HEAD") expect(await response.text()).toBe("");
});

it("accepts a localhost MCP preflight with the retired settings present", async () => {
  const response = await site.request(
    "/mcp",
    {
      method: "OPTIONS",
      headers: { origin: "http://localhost:6274", "access-control-request-method": "POST" },
    },
    bindings,
  );
  expect(response.headers.get("x-two-renderer")).toBe("kit");
  expect(response.ok).toBe(true);
  expect(response.headers.get("access-control-allow-origin")).toBeTruthy();
});
