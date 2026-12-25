import { expect, it } from "vitest";
import { STAGING_APP_URL } from "../src/qa";
import { env } from "./helpers/member-data";
import site from "./helpers/site-app";

const preview = "/admin/queue/failed/42/preview";

it.each([
  ["/robots.txt", 200],
  ["/sitemap_index.xml", 200],
  ["/sitemap.xml?crawler=1", 301],
  [preview, 404],
  ["/admin/queue/source-evidence/42", 404],
] as const)("serves %s with status %s", async (path, status) => {
  for (const method of ["GET", "HEAD"]) {
    const response = await site.request(path, { method }, env);
    expect(response.status).toBe(status);
    expect(response.headers.get("x-two-renderer")).toBe("kit");
    expect(response.headers.has("set-cookie")).toBe(false);
    if (status === 301) expect(response.headers.get("location")).toBe("/sitemap_index.xml");
    if (method === "HEAD") expect(await response.text()).toBe("");
    else if (status === 404) {
      expect(await response.json()).toEqual({
        error: path === preview ? "preview_disabled" : "evidence_disabled",
        request_id: response.headers.get("x-request-id"),
      });
    }
  }
});

it("refuses HEAD before looking up a staging preview", async () => {
  const response = await site.request(
    preview,
    {
      method: "HEAD",
      headers: { origin: STAGING_APP_URL },
    },
    {
      ...env,
      APP_URL: STAGING_APP_URL,
      QUEUE_RECONCILE_PREVIEW_ENABLED: "true",
      QUEUE_RECONCILE_OPERATOR_ID: "100000000000000129",
    },
  );
  expect(response.status).toBe(405);
  expect(response.headers.get("allow")).toBe("GET");
  expect(response.headers.get("x-two-renderer")).toBe("kit");
  expect(await response.text()).toBe("");
});

it("preserves MCP preflight on Kit", async () => {
  const response = await site.request("/mcp", { method: "OPTIONS" }, env);
  expect(response.status).toBe(200);
  expect(response.headers.get("access-control-allow-origin")).toBe("*");
  expect(response.headers.get("x-two-renderer")).toBe("kit");
});
