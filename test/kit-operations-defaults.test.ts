import { expect, it } from "vitest";
import { STAGING_APP_URL } from "../src/qa";
import { env } from "./helpers/member-data";
import site from "./helpers/site-app";

const preview = "/admin/queue/failed/42/preview";

it.each([
  ["KIT_ROUTE_SEO", "/robots.txt", 200],
  ["KIT_ROUTE_SEO", "/sitemap_index.xml", 200],
  ["KIT_ROUTE_SEO", "/sitemap.xml?crawler=1", 301],
  ["KIT_ROUTE_ADMIN_QUEUE_PREVIEW", preview, 404],
  ["KIT_ROUTE_ADMIN_SOURCE_EVIDENCE", "/admin/queue/source-evidence/42", 404],
] as const)("serves %s on %s and supports rollback", async (key, path, status) => {
  for (const flag of [undefined, "true", "false"]) {
    for (const method of ["GET", "HEAD"]) {
      const response = await site.request(path, { method }, { ...env, [key]: flag });
      expect(response.status).toBe(status);
      expect(response.headers.get("x-two-renderer")).toBe(flag === "false" ? null : "kit");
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
  }
});

it("refuses HEAD before looking up a staging preview", async () => {
  for (const flag of [undefined, "false"]) {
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
        KIT_ROUTE_ADMIN_QUEUE_PREVIEW: flag,
      },
    );
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("GET");
    expect(response.headers.get("x-two-renderer")).toBe(flag ? null : "kit");
    expect(await response.text()).toBe("");
  }
});

it("preserves MCP preflight on Kit and rollback", async () => {
  for (const flag of [undefined, "true", "false"]) {
    const response = await site.request(
      "/mcp",
      { method: "OPTIONS" },
      { ...env, KIT_ROUTE_MCP: flag },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(response.headers.get("x-two-renderer")).toBe(flag === "false" ? null : "kit");
  }
});
