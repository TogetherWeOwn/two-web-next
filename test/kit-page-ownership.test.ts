import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  assertCheckoutEdgeAssets,
  assertEdgeServablePublicFiles,
  KIT_RUN_WORKER_FIRST,
  publicAssetPaths,
} from "../ci/kit-asset-routing.mjs";
import { readWranglerConfig } from "../ci/wrangler-config.mjs";
import type { Env } from "../src/env";
import { anonCacheSource, anonEventsKey, writeAnonCache } from "../src/events/anon-cache";
import { dispatchEventsRequest } from "../src/kit-events";
import {
  KIT_RENDERER_HEADER,
  KIT_RENDERER_VALUE,
  ROUTE_MANIFEST,
  dispatchHookRequest,
  type HookDispatchDeps,
  kitCoreOpsFamily,
} from "../src/route-ownership";
import { deployVersionResponse } from "../src/version";

const APEX = "https://togetherweown.com";
const STAGING_APP_URL = "https://next.togetherweown.com";
const LOOPBACK = "http://127.0.0.1:8787";
const staging = readWranglerConfig(readFileSync("web/wrangler.staging.jsonc", "utf8"));
const main = readWranglerConfig(readFileSync("wrangler.jsonc", "utf8"));
const jobs = readWranglerConfig(readFileSync("wrangler.jobs.jsonc", "utf8"));

const LEGACY_ADMIN_REDIRECTS = ["/admin/events/create", "/admin/events/:key/edit"];
const pagePaths = ROUTE_MANIFEST.filter(({ path }) => !LEGACY_ADMIN_REDIRECTS.includes(path)).map(
  ({ path }) =>
    path
      .replace(":id", "1")
      .replace(":key", "event")
      .replace(":user", "1")
      .replace(":signal", "unknown"),
);

function pageDeps(appUrl: string) {
  return {
    appUrl,
    featuredImageHosts: "",
    resolveUnmatched: vi.fn(async () => new Response("unmatched")),
    sessionFor: vi.fn(async () => ({
      status: "guest" as const,
      session: null,
      returnTo: null,
      joinResult: null,
      expiredWrite: null,
    })),
    recoveryPage: (
      _request: Request,
      render: Parameters<NonNullable<HookDispatchDeps["recoveryPage"]>>[1],
    ) => render({ title: "", message: "", retryUrl: "/", retryLabel: "" }),
    resolve: vi.fn(
      async () =>
        new Response("<html>kit page</html>", {
          headers: { "content-type": "text/html", "cache-control": "public, max-age=300" },
        }),
    ),
  };
}

async function dispatchPage(
  path: string,
  {
    appUrl = APEX,
    origin = appUrl,
    routeId,
    isDataRequest = false,
    deps = pageDeps(appUrl),
    ...init
  }: RequestInit & {
    appUrl?: string;
    origin?: string;
    routeId?: string;
    isDataRequest?: boolean;
    deps?: ReturnType<typeof pageDeps> & Partial<HookDispatchDeps>;
  } = {},
) {
  const url = new URL(path, origin);
  const target = new URL(url);
  if (isDataRequest) target.pathname = target.pathname.replace(/\/$/, "") + "/__data.json";
  const request = new Request(target, init);
  const event = { request, url, route: { id: routeId ?? url.pathname }, isDataRequest };
  const response = await dispatchHookRequest(event, deps);
  const owner =
    response.headers.get(KIT_RENDERER_HEADER) === KIT_RENDERER_VALUE ? "kit" : "unmatched";
  if (owner === "kit") expect(deps.resolveUnmatched, path).not.toHaveBeenCalled();
  else {
    expect(deps.resolveUnmatched, path).toHaveBeenCalledExactlyOnceWith(request);
    expect(deps.resolve, path).not.toHaveBeenCalled();
  }
  return { owner, response };
}

describe.each([
  ["/version", "/%76ersion", ["GET", "HEAD"], ["POST", "OPTIONS"]],
  ["/up", "/%75p", ["GET", "HEAD"], ["POST", "OPTIONS"]],
  ["/csp-reports", "/%63sp-reports", ["POST"], ["GET", "HEAD", "PATCH", "OPTIONS"]],
  ["/__probe/alert", "/__probe/%61lert", ["POST"], ["GET", "HEAD", "PATCH", "OPTIONS"]],
  ["/__probe/voice-move", "/__probe/%76oice-move", ["POST"], ["GET", "HEAD", "PATCH", "OPTIONS"]],
  [
    "/__probe/voice-move/session",
    "/__probe/voice-move/%73ession",
    ["POST"],
    ["GET", "HEAD", "PATCH", "OPTIONS"],
  ],
] as const)("Kit %s endpoint", (path, encodedPath, methods, otherMethods) => {
  async function serve({
    appUrl = STAGING_APP_URL,
    origin = appUrl,
    method = methods[0],
    requestPath = `${path}?verify=1`,
    eventPath = path,
    eventOrigin = appUrl,
    routeId = path,
    isDataRequest = false,
    host = new URL(appUrl).host,
    reportOrigin,
    kit = false,
  }: {
    appUrl?: string;
    origin?: string;
    method?: string;
    requestPath?: string;
    eventPath?: string;
    eventOrigin?: string;
    routeId?: string;
    isDataRequest?: boolean;
    host?: string;
    reportOrigin?: string;
    kit?: boolean;
  }) {
    const request = new Request(new URL(requestPath, origin), {
      method,
      headers: {
        host,
        "cf-ray": "0123456789abcdef-IAD",
        ...(reportOrigin === undefined ? {} : { origin: reportOrigin }),
        ...(path.startsWith("/__probe/") ? { origin: appUrl } : {}),
      },
    });
    const event = {
      request,
      url: new URL(eventPath, eventOrigin),
      route: { id: routeId },
      isDataRequest,
    };
    const deps = {
      ...pageDeps(appUrl),
      apiFamilies: [kitCoreOpsFamily(appUrl)],
      resolve: vi.fn(async () =>
        path === "/csp-reports"
          ? new Response(null, { status: 204, headers: { "cache-control": "no-store" } })
          : deployVersionResponse(),
      ),
    };
    const response = await dispatchHookRequest(event, deps);
    expect(response.headers.get(KIT_RENDERER_HEADER)).toBe(kit ? KIT_RENDERER_VALUE : null);
    expect(deps.sessionFor).not.toHaveBeenCalled();
    if (kit) {
      expect(deps.resolveUnmatched).not.toHaveBeenCalled();
      expect(deps.resolve).toHaveBeenCalledExactlyOnceWith(event);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("x-request-id")).toBe("0123456789abcdef-IAD");
    } else {
      expect(deps.resolve).not.toHaveBeenCalled();
      expect(deps.resolveUnmatched).toHaveBeenCalledExactlyOnceWith(request);
    }
  }

  it.each([APEX, STAGING_APP_URL, LOOPBACK])("answers on %s", async (appUrl) => {
    for (const method of methods) await serve({ appUrl, kit: true, method });
  });

  it.each([443, 8443, 2053])("checks public health reads on port %s", async (port) => {
    const origin = `${APEX}:${port}`;
    const host = new URL(origin).host;
    for (const method of methods) {
      for (const requestPath of method === "POST" ? [path] : [path, encodedPath]) {
        await serve({
          appUrl: APEX,
          host,
          origin,
          eventOrigin: origin,
          requestPath,
          eventPath: requestPath,
          method,
          kit: port === 443 || method === "GET" || method === "HEAD",
        });
      }
    }
  });

  it("keeps checking both authorities, scheme and event URL on alternate ports", async () => {
    const origin = `${STAGING_APP_URL}:8443`;
    for (const method of methods) {
      await serve({ method, origin, eventOrigin: origin, host: "other.example:8443" });
      await serve({ method, origin, eventOrigin: origin, host: "next.togetherweown.com:65536" });
      await serve({ method, origin, eventOrigin: STAGING_APP_URL });
      const insecure = "http://next.togetherweown.com:8443";
      await serve({ method, origin: insecure, eventOrigin: insecure });
    }
  });

  it.each([`${APEX}/`, `${STAGING_APP_URL}/`, `${LOOPBACK}/`])(
    "stays unmatched for the noncanonical APP_URL %s",
    async (appUrl) => {
      for (const method of methods) await serve({ appUrl, method });
    },
  );

  it.each([
    ...otherMethods.map((method) => ({ method })),
    { requestPath: `${path}/` },
    { requestPath: encodedPath },
    { requestPath: `${path}%FF` },
    { requestPath: `${path}/__data.json`, isDataRequest: true },
    { requestPath: `${path}/%5F%5Fdata.json` },
    { isDataRequest: true },
    { routeId: "/[...path]" },
    { eventPath: "/other" },
    { origin: "http://next.togetherweown.com" },
    { eventOrigin: "http://next.togetherweown.com" },
    { host: "foreign.example.test" },
  ])("keeps the original request unmatched for %j", async (options) => {
    for (const method of "method" in options ? [options.method] : methods)
      await serve({ ...options, method });
  });

  if (path === "/csp-reports") {
    it("accepts a report from a foreign Origin", async () => {
      await serve({ reportOrigin: "https://foreign.example.test", kit: true });
    });
  }
});

describe("Kit staging Wrangler config", () => {
  it("keeps the existing staging Worker contract", () => {
    expect(staging.name).toBe("two-web-next");
    expect(staging.main).toBe(".svelte-kit/cloudflare/_worker.js");
    expect(staging.routes).toEqual([{ pattern: "next.togetherweown.com", custom_domain: true }]);
    expect(staging.vars?.APP_URL).toBe(STAGING_APP_URL);
    expect(staging.version_metadata).toEqual({ binding: "CF_VERSION_METADATA" });
    expect(staging.tail_consumers).toEqual([{ service: "two-web-next-alerts" }]);
    expect(staging.assets).toEqual({
      directory: ".svelte-kit/cloudflare",
      binding: "ASSETS",
      run_worker_first: KIT_RUN_WORKER_FIRST,
    });
    expect(staging.placement).toEqual({ region: "aws:us-east-1" });
    expect(staging.hyperdrive).toEqual(main.hyperdrive);
    expect(staging.vars?.DISCORD_CLIENT_ID).toBe(main.vars?.DISCORD_CLIENT_ID);
    expect(staging.vars?.DISCORD_GUILD_ID).toBe(main.vars?.DISCORD_GUILD_ID);
    expect(staging.vars?.DISCORD_MODERATOR_ROLE_IDS).toBe(main.vars?.DISCORD_MODERATOR_ROLE_IDS);
    expect(staging.vars?.DISCORD_INVITE_URL).toBe(main.vars?.DISCORD_INVITE_URL);
    expect(staging.vars?.FEATURED_IMAGE_HOSTS).toBe(main.vars?.FEATURED_IMAGE_HOSTS);
    expect(staging.keep_vars).toBe(true);
    expect(staging.queues?.producers).toEqual(main.queues?.producers);
    expect(staging.queues?.consumers).toBeUndefined();
    expect(staging.triggers?.crons).toEqual([]);
    expect(staging.vars).not.toHaveProperty("QA_AUTH_TOKEN");
  });

  it("serves only existing files from the edge and keeps every route on the Worker", () => {
    const production = readWranglerConfig(readFileSync("web/wrangler.production.jsonc", "utf8"));
    expect(production.assets?.run_worker_first).toBe(KIT_RUN_WORKER_FIRST);
    expect(KIT_RUN_WORKER_FIRST).toBe(false);
    expect(main.assets?.run_worker_first).toBe(true);
    expect(() => assertCheckoutEdgeAssets()).not.toThrow();
    const inventory = JSON.parse(readFileSync("test/fixtures/route-inventory.json", "utf8"));
    const refuse = (path: string, message: RegExp) =>
      expect(() => assertEdgeServablePublicFiles([path], inventory)).toThrow(message);
    refuse("/robots.txt", /shadow the route \/robots\.txt/);
    refuse("/Llms.txt", /shadow the route \/llms\.txt/);
    refuse("/about.html", /reviewed static type/);
    refuse("/api/public/missing.txt", /Worker namespace \/api/);
    refuse("/events", /reviewed static type/);
    refuse("/_app/x.js", /Unsupported/);
    refuse("/.well-known/security.txt", /Unsupported/);
    expect(() => assertEdgeServablePublicFiles(publicAssetPaths(), inventory)).not.toThrow();
  });

  it("leaves the jobs Worker as the sole consumer and cron owner", () => {
    expect(staging.queues?.producers).toEqual(jobs.queues?.producers);
    expect(staging.queues?.consumers).toBeUndefined();
    expect(staging.triggers?.crons).toEqual([]);
    expect(jobs.queues?.consumers?.map((entry: { queue: string }) => entry.queue)).toEqual([
      "two-sync-event",
      "two-internal-action",
    ]);
    expect(jobs.triggers?.crons).toEqual(["*/10 * * * *", "0 0 * * *"]);
  });
});

describe("page ownership", () => {
  it.each([APEX, STAGING_APP_URL, LOOPBACK])(
    "renders every page with SvelteKit for GET and HEAD on %s",
    async (appUrl) => {
      for (const path of pagePaths) {
        for (const method of ["GET", "HEAD"]) {
          const { owner } = await dispatchPage(path, { appUrl, method });
          expect(owner, `${method} ${path}`).toBe("kit");
        }
      }
    },
  );

  it.each([
    [{ "sec-fetch-dest": "document", "sec-fetch-mode": "navigate" }],
    [{ "x-two-island": "past-events", accept: "text/html" }],
    [{ "sec-fetch-dest": "empty", "sec-fetch-mode": "same-origin" }],
    [{ "sec-purpose": "prefetch" }],
    [{ "x-moz": "prefetch" }],
    [{ "user-agent": "curl/8.0", accept: "*/*" }],
  ])("serves the same renderer and cache policy to every client (%j)", async (headers) => {
    const { owner, response } = await dispatchPage("/events/past?page=2", { headers });
    expect(owner).toBe("kit");
    expect(response.headers.get("cache-control")).toBe("public, max-age=300");
  });

  it.each(["OPTIONS", "POST", "PUT", "PATCH", "DELETE"])(
    "leaves %s on a page path to the unmatched handler",
    async (method) => {
      for (const path of pagePaths)
        expect((await dispatchPage(path, { method })).owner, path).toBe("unmatched");
    },
  );

  it.each([
    "/up",
    "/version",
    "/csp-reports",
    "/__probe/alert",
    "/api/agent-events",
    "/_app/immutable/asset.js",
    "/events/past/",
    "/events/past/other",
    "/about/other",
    "/admin/attendance",
    "/admin/reconciliation",
    "/__site/error",
  ])("does not admit the unlisted path %s", async (path) => {
    expect((await dispatchPage(path)).owner).toBe("unmatched");
  });

  it("refuses the literal hotzone data path as an unknown signal and passes other data requests to the fallback", async () => {
    for (const path of pagePaths) {
      const { owner } = await dispatchPage(path, { isDataRequest: true });
      expect(owner, path).toBe(path === "/hotzones" ? "kit" : "unmatched");
    }
  });

  it.each(["https://preview.example.test", "https://evil.example"])(
    "leaves an untrusted request origin to the unmatched handler (%s)",
    async (origin) => {
      expect((await dispatchPage("/events/past", { origin })).owner).toBe("unmatched");
    },
  );

  it.each([
    [APEX, "/admin/ops-overrides", false, "kit"],
    [APEX, "/admin/ops-overrides", true, "unmatched"],
    [APEX, "/admin/queue/source-evidence/1", false, "unmatched"],
  ] as const)(
    "admits operator ownership on %s for %s (data %s)",
    async (origin, path, isDataRequest, expected) => {
      const deps = {
        ...pageDeps(origin),
        admin: {
          env: { APP_URL: origin } as Env,
          completeForm: () => {
            throw new Error("operator route touched the form layer");
          },
        },
      };
      const { owner } = await dispatchPage(path, { isDataRequest, deps });
      expect(owner).toBe(expected);
      expect(deps.sessionFor).not.toHaveBeenCalled();
    },
  );

  it("renders Events with SvelteKit after a Hono cache fill on the same Worker", async () => {
    const env = { APP_URL: APEX } as Env;
    const cached = { status: 200, cacheControl: "public, max-age=60", vary: null, body: "Hono" };
    writeAnonCache(anonEventsKey("GET", "/events", false), anonCacheSource(env), cached, 60_000);
    const deps = {
      ...pageDeps(APEX),
      eventsPage: ((request, render) =>
        dispatchEventsRequest(request, env, render, {
          guard: async () => null,
        })) satisfies HookDispatchDeps["eventsPage"],
    };
    const { response } = await dispatchPage("/events", { deps });
    expect(await response.text()).toBe("<html>kit page</html>");
  });
});
