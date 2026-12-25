import { drizzle } from "drizzle-orm/pg-proxy";
import { build } from "esbuild";
import { Hono } from "hono";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { parse } from "parse5";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ownerGamesFor } from "../src/games/owner-games";
import { kitProfileDeps, resolveKitProfile } from "../src/profiles/kit";
import { createMemoryProfileStore } from "../src/profiles/store";
import { consumeLoginReturn, LOGIN_INTENDED_COOKIE } from "../src/return-journey";
import { dispatchHookRequest, ROUTE_MANIFEST } from "../src/route-ownership";
import { createKitSsrRenderer } from "./helpers/kit-ssr-render";

const APP = "https://next.example.test";
const SECRET = "test-session-secret-at-least-32-bytes-long";
const USER = "100000000000000001";
const fixtureEnv = { SESSION_SECRET: SECRET, APP_URL: APP };
const callback = new Hono();
callback.get("/consume", async (c) => c.text((await consumeLoginReturn(c)) ?? "default"));

async function bundledModule(entry, virtualModules = new Map()) {
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL(entry, import.meta.url))],
    bundle: true,
    format: "esm",
    platform: "node",
    tsconfigRaw: { compilerOptions: {} },
    define: {
      __SVELTEKIT_DEV__: "false",
      __SVELTEKIT_PATHS_BASE__: '""',
      __SVELTEKIT_PATHS_ASSETS__: '""',
      __SVELTEKIT_APP_DIR__: '"_app"',
      __SVELTEKIT_PATHS_RELATIVE__: "false",
      "process.env.NODE_ENV": '"production"',
    },
    write: false,
    plugins: [
      {
        name: "profile-load-fixtures",
        setup(builder) {
          builder.onResolve({ filter: /.*/ }, ({ path }) => {
            if (virtualModules.has(path)) return { path, namespace: "profile-load-fixtures" };
          });
          builder.onLoad({ filter: /.*/, namespace: "profile-load-fixtures" }, ({ path }) => ({
            contents: virtualModules.get(path),
            loader: "js",
          }));
        },
      },
    ],
  });
  return import(
    `data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`
  );
}

let cookieRuntime;
const loads = new Map();
beforeAll(async () => {
  cookieRuntime = await bundledModule(
    "../web/node_modules/@sveltejs/kit/src/runtime/server/cookie.js",
    new Map([["<sveltekit:generated>/server.js", "export const get_hooks = async () => ({});"]]),
  );
  for (const [route, entry, modelImport] of [
    ["/profile", "../web/src/routes/profile/+page.server.ts", "../../../../src/profiles/kit"],
    [
      `/members/${USER}`,
      "../web/src/routes/members/[user]/+page.server.ts",
      "../../../../../src/profiles/kit",
    ],
  ]) {
    const modules = new Map([
      [
        "@sveltejs/kit",
        `export const error = (status, message) => { throw {status, message}; };
        export const fail = (status, data) => ({ status, data });
        export const redirect = (status, location) => { throw {status, location}; };`,
      ],
      ["cloudflare:workers", `export const env = ${JSON.stringify(fixtureEnv)};`],
      [
        modelImport,
        "export const kitProfileDeps = (env) => globalThis.__profileLoadDeps(env); export const resolveKitProfile = (...args) => globalThis.__profileLoadResolve(...args);",
      ],
      [
        "../../../../src/games/owner-games",
        "export const ownerGamesFor = (...args) => globalThis.__profileLoadGames(...args);",
      ],
    ]);
    loads.set(route, (await bundledModule(entry, modules)).load);
  }
});

async function bounce(route, suffix, status = "guest") {
  let storeReads = 0;
  globalThis.__profileLoadDeps = (env) => ({
    ...kitProfileDeps(env),
    storeFor: async () => ({
      find: async () => {
        storeReads++;
        throw new Error("unexpected read");
      },
    }),
  });
  globalThis.__profileLoadResolve = resolveKitProfile;
  const url = new URL(`${APP}${route}${suffix}`);
  const request = new Request(url);
  const state = cookieRuntime.get_cookies(request, url);
  state.set_trailing_slash("ignore");
  const headers = new Headers();
  let refusal;
  try {
    await loads.get(route)({
      locals: { status, session: null },
      url,
      cookies: state.cookies,
      params: { user: USER },
      setHeaders: (values) => {
        for (const [name, value] of Object.entries(values)) headers.set(name, value);
      },
    });
  } catch (e) {
    refusal = e;
  } finally {
    delete globalThis.__profileLoadDeps;
    delete globalThis.__profileLoadResolve;
  }
  cookieRuntime.add_cookies_to_headers(headers, [...state.new_cookies.values()]);
  return { refusal, headers, storeReads };
}

for (const route of ["/profile", `/members/${USER}`]) {
  describe(`${route} real load guest bounce`, () => {
    it.each(["", "?tab=games&from=board", "?q=%E4%B8%AD%25%2B%3D%3B"])(
      "returns to the exact intended page after sign-in (%s)",
      async (suffix) => {
        const { refusal, headers, storeReads } = await bounce(route, suffix);
        expect(refusal).toEqual({ status: 302, location: "/auth/discord" });
        expect(storeReads).toBe(0);
        expect(headers.get("cache-control")).toBe("no-store, private");
        expect(headers.get("vary")).toBe("Cookie");
        const cookies = headers.getSetCookie();
        expect(cookies).toHaveLength(1);
        expect(cookies[0]).toMatch(/; Path=\/; HttpOnly; Secure; SameSite=Lax/i);
        expect(cookies[0]).toMatch(/Max-Age=600/i);
        const done = await callback.request(
          "/consume",
          {
            headers: { cookie: cookies[0].split(";")[0] },
          },
          fixtureEnv,
        );
        expect(await done.text()).toBe(`${route}${suffix}`);
      },
    );

    it("emits a clearing cookie when the destination exceeds the byte bound", async () => {
      const { refusal, headers, storeReads } = await bounce(route, `?q=${"a".repeat(513)}`);
      expect(refusal).toEqual({ status: 302, location: "/auth/discord" });
      expect(storeReads).toBe(0);
      expect(headers.get("cache-control")).toBe("no-store, private");
      expect(headers.get("vary")).toBe("Cookie");
      expect(headers.getSetCookie()).toHaveLength(1);
      expect(headers.getSetCookie()[0]).toContain(`${LOGIN_INTENDED_COOKIE}=; Max-Age=0`);
    });

    it("unknown session refuses without an intended cookie or private store read", async () => {
      const { refusal, headers, storeReads } = await bounce(route, "", "unknown");
      expect(refusal.status).toBe(503);
      expect(headers.getSetCookie()).toEqual([]);
      expect(storeReads).toBe(0);
    });
  });
}

describe("/profile real response for its owner", () => {
  let page;
  beforeAll(async () => {
    page = await createKitSsrRenderer("web/src/routes/profile/+page.svelte");
  });
  afterAll(() => {
    page?.cleanup();
    for (const seam of ["Deps", "Resolve", "Games"]) delete globalThis[`__profileLoad${seam}`];
  });

  function respond(method) {
    const env = {
      ADMIN_DB: drizzle(async () => ({ rows: [] })),
      ACCOUNT_GAME_LISTS_ENABLED: "true",
      IGDB_GAMES_ENABLED: "true",
      STEAM_LINKING_ENABLED: "true",
    };
    const member = { id: USER, username: "alice", avatar: null, bio: null, games: [] };
    const store = createMemoryProfileStore([{ ...member, timezone: null }]);
    globalThis.__profileLoadDeps = () => ({ storeFor: async () => store, statsFor: () => null });
    globalThis.__profileLoadResolve = resolveKitProfile;
    globalThis.__profileLoadGames = (_env, id, url) => ownerGamesFor(env, id, url);
    const url = new URL("/profile", APP);
    return dispatchHookRequest(
      { request: new Request(url, { method }), url, route: { id: "/profile" } },
      {
        appUrl: APP,
        manifest: ROUTE_MANIFEST.map((entry) =>
          entry.path === "/profile" ? { ...entry, enabled: true } : entry,
        ),
        resolveUnmatched: async () => new Response(null, { status: 500 }),
        sessionFor: async () => ({
          status: "authenticated",
          session: { userId: USER, username: "alice", member: true, moderator: false },
        }),
        accessSink: async () => async () => true,
        resolve: async ({ locals, request }) => {
          const headers = new Headers({ "content-type": "text/html" });
          const data = await loads.get("/profile")({
            locals,
            request,
            url,
            setHeaders: (values) => {
              for (const [name, value] of Object.entries(values)) headers.set(name, value);
            },
          });
          return new Response(method === "HEAD" ? null : page.renderPage(data), { headers });
        },
      },
    );
  }

  it("lets the shipped script show the page it was sent", async () => {
    const response = await respond("GET");
    expect(response.status).toBe(200);
    const attributes = (node) => [
      ...(node.attrs ?? []),
      ...(node.childNodes ?? []).flatMap(attributes),
    ];
    const sent = attributes(parse(await response.text())).find(
      ({ name }) => name === "data-profile-version",
    );
    expect(sent?.value).toBeTruthy();
    const profile = { hidden: true, dataset: { profileVersion: sent.value } };
    const window = new EventTarget();
    const checks = [];
    runInNewContext(readFileSync("public/islands/member-profile.js", "utf8"), {
      window,
      document: Object.assign(new EventTarget(), {
        querySelector: () => ({ closest: () => profile, querySelector: () => null }),
      }),
      location: { hash: "" },
      fetch: (_path, { method }) => {
        const check = respond(method);
        checks.push(check);
        return check;
      },
      AbortController,
    });
    window.dispatchEvent(new Event("pageshow"));
    expect((await checks[0]).status).toBe(200);
    await vi.waitFor(() => expect(profile.hidden).toBe(false));
  });
});
