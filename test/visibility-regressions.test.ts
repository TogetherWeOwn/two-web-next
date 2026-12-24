import { readdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { eq } from "drizzle-orm";
import { build } from "esbuild";
import { serializeSigned } from "hono/utils/cookie";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { EnvWithAdminDb } from "../src/admin/db";
import { events, rsvps } from "../src/db/admin-schema";
import { games } from "../src/db/catalog-schema";
import { memberGameLists, profiles, users } from "../src/db/schema";
import { factsFor, type LiveFeed } from "../src/discord-live/feed";
import { LOGIN_INTENDED_COOKIE } from "../src/return-journey";
import { STAGING_APP_URL } from "../src/qa";
import { SESSION_COOKIE } from "../src/session-cookie";
import {
  createMemorySessionStore,
  hashToken,
  newSessionToken,
  type SessionStore,
} from "../src/sessions";
import { botFeed, liveEnv } from "./fixtures/discord-live";
import { createMemberDataFixture, type MemberDataFixture } from "./helpers/member-data-db";

const APP = "https://next.example.test";
const OTHER_ORIGIN = "https://other.example.test";
const SESSION_SECRET = "visibility-regression-secret-at-least-32-bytes";
const REQUEST_ID = "01ARYZ6S41AAAAAAAAAAAAAAAA";

// Synthetic members only (no real Discord IDs or member records).
const OWNER_ID = "900000000000000101";
const VIEWER_ID = "900000000000000102";
const MOD_ID = "900000000000000103";
const OUTSIDER_ID = "900000000000000104";
const OWNER_NAME = "synth-vis-owner-101";
const VIEWER_NAME = "synth-vis-viewer-102";
const MOD_NAME = "synth-vis-mod-103";
const OUTSIDER_NAME = "synth-vis-outsider-104";
const PUBLISHED_EVENT_KEY = "01J5V000000000000000000001";
const ENDED_EVENT_KEY = "01J5V000000000000000000002";
const DRAFT_EVENT_KEY = "01J5V000000000000000000003";
const CANCELLED_EVENT_KEY = "01J5V000000000000000000004";
const ALLOWLISTED_SLUG = "synth-open-horizon";
const DELISTED_SLUG = "synth-delisted-vault";

type VisibilityClass =
  | "public-anonymous"
  | "member-session"
  | "moderator-admin"
  | "auth-or-probe"
  | "internal"
  | "hono-fallback";

const KIT_ROUTES_BY_VISIBILITY: Record<VisibilityClass, readonly string[]> = {
  "public-anonymous": [
    "+layout.server.ts",
    "+page.server.ts",
    ".well-known/security.txt/+server.ts",
    "about.md/+server.ts",
    "about/+page.server.ts",
    "api/public/community/+server.ts",
    "api/public/events/+server.ts",
    "api/public/events/[key]/+server.ts",
    "api/public/join/+server.ts",
    "community/+server.ts",
    "deals.md/+server.ts",
    "deals/+page.server.ts",
    "discord/+server.ts",
    "e/[key].md/+server.ts",
    "e/[key]/+layout.server.ts",
    "e/[key]/+page.server.ts",
    "events.ics/+server.ts",
    "events.md/+server.ts",
    "events.rss/+server.ts",
    "events/+server.ts",
    "events/[key].ics/+server.ts",
    "events/past/+page.server.ts",
    "faq.md/+server.ts",
    "faq/+page.server.ts",
    "games/+page.server.ts",
    "games/[slug].md/+server.ts",
    "games/[slug]/+page.server.ts",
    "games/[slug]/share.png/+server.ts",
    "hotzones/+page.server.ts",
    "hotzones/[signal]/+page.server.ts",
    "igdb-images/[size]/[filename]/+server.ts",
    "join.md/+server.ts",
    "join/+page.server.ts",
    "llms.txt/+server.ts",
    "mcp/+server.ts",
    "openapi.json/+server.ts",
    "privacy.md/+server.ts",
    "privacy/+page.server.ts",
    "robots.txt/+server.ts",
    "rules.md/+server.ts",
    "rules/+page.server.ts",
    "sitemap_index.xml/+server.ts",
    "terms.md/+server.ts",
    "terms/+page.server.ts",
    "tools/crossplay-checker.md/+server.ts",
    "tools/crossplay-checker/+page.server.ts",
    "tools/game-picker/+page.server.ts",
    "tools/timezone-planner.md/+server.ts",
    "tools/timezone-planner/+page.server.ts",
    "up/+server.ts",
    "version/+server.ts",
  ],
  "member-session": [
    "account/games/+server.ts",
    "e/[key]/rsvp/+server.ts",
    "events.json/+server.ts",
    "events/[key]/+server.ts",
    "events/[key]/[action]/+server.ts",
    "events/[key]/rsvp/+server.ts",
    "game-reviews/[slug]/+server.ts",
    "game-reviews/[slug]/form/+server.ts",
    "game-reviews/[slug]/reports/+server.ts",
    "leaderboards/members/+page.server.ts",
    "members/+page.server.ts",
    "members/[user]/+page.server.ts",
    "members/[user]/+server.ts",
    "profile/+page.server.ts",
  ],
  "moderator-admin": [
    "admin/+layout.server.ts",
    "admin/+page.server.ts",
    "admin/activity-log/+page.server.ts",
    "admin/affiliate-programs/+server.ts",
    "admin/affiliate-programs/[store]/+server.ts",
    "admin/attendance/+page.server.ts",
    "admin/events/+page.server.ts",
    "admin/events/[key]/+page.server.ts",
    "admin/events/[key]/cancel/+server.ts",
    "admin/events/[key]/duplicate/+server.ts",
    "admin/events/[key]/edit/+server.ts",
    "admin/events/[key]/publish/+server.ts",
    "admin/events/[key]/rsvp-pause/+server.ts",
    "admin/events/[key]/rsvp-reopen/+server.ts",
    "admin/events/create/+server.ts",
    "admin/events/new/+page.server.ts",
    "admin/featured-contents/+server.ts",
    "admin/featured-contents/[id]/edit/+server.ts",
    "admin/featured-contents/create/+server.ts",
    "admin/featured/+page.server.ts",
    "admin/featured/[id]/+page.server.ts",
    "admin/featured/[id]/delete/+server.ts",
    "admin/featured/[id]/unpublish/+server.ts",
    "admin/featured/new/+page.server.ts",
    "admin/game-reviews/+server.ts",
    "admin/game-reviews/[id]/+server.ts",
    "admin/join-attempts/+page.server.ts",
    "admin/join-attempts/[id]/+page.server.ts",
    "admin/ops-overrides/+server.ts",
    "admin/queue/failed/[id]/preview/+server.ts",
    "admin/queue/failed/[id]/redispatch/+server.ts",
    "admin/queue/source-evidence/[id]/+server.ts",
    "admin/reconciliation/+page.server.ts",
    "admin/reconciliation/[key]/+page.server.ts",
  ],
  "auth-or-probe": [
    "__probe/alert/+server.ts",
    "__probe/voice-move/+server.ts",
    "__probe/voice-move/session/+server.ts",
    "alerts/stop/+page.server.ts",
    "api/agent-events/+server.ts",
    "auth/discord/+server.ts",
    "auth/discord/callback/+server.ts",
    "auth/discord/redirect/+server.ts",
    "auth/qa/[identity]/+server.ts",
    "auth/recover/+page.server.ts",
    "auth/status/+server.ts",
    "auth/steam/callback/+server.ts",
    "auth/steam/consent/+server.ts",
    "auth/steam/login/+server.ts",
    "auth/steam/sync/+server.ts",
    "auth/steam/unlink/+server.ts",
    "csp-reports/+server.ts",
    "join/callback/+server.ts",
    "join/discord/+server.ts",
    "login/+server.ts",
    "logout/+server.ts",
    "logout/everywhere/+server.ts",
  ],
  internal: [
    "__site/admin-error/+page.server.ts",
    "__site/admin-event-edit/+page.server.ts",
    "__site/admin-event-new/+page.server.ts",
    "__site/error/+page.server.ts",
    "__site/events-search-too-long/+page.server.ts",
    "__site/featured-form/+page.server.ts",
    "__site/hotzone-refusal/+page.server.ts",
    "__site/ops-overrides/+page.server.ts",
    "__site/profile-draft/+page.server.ts",
    "__site/recovery/+page.server.ts",
    "__site/rsvp-refusal/+page.server.ts",
  ],
  "hono-fallback": ["[...path]/+server.ts"],
};

type TestEnv = EnvWithAdminDb & { SESSION_STORE?: SessionStore };

type CookieJar = {
  get: (name: string) => string | undefined;
  set: (name: string, value: string, options: Record<string, unknown>) => void;
  delete: (name: string, options: Record<string, unknown>) => void;
};

type KitHooksModule = {
  handle: (input: {
    event: {
      request: Request;
      url: URL;
      locals: Record<string, unknown>;
      route: { id: string | null };
      isDataRequest: boolean;
      cookies: CookieJar;
    };
    resolve: (event: unknown, opts?: unknown) => Promise<Response>;
  }) => Promise<Response>;
};

type KitLoadFn = (event: {
  url: URL;
  params: Record<string, string>;
  request: Request;
  locals: Record<string, unknown>;
  cookies: CookieJar;
  setHeaders: (values: Record<string, string>) => void;
}) => Promise<Record<string, unknown>>;

type KitRequestHandler = (event: {
  request: Request;
  params: Record<string, string>;
  locals: Record<string, unknown>;
}) => Promise<Response> | Response;

const ENV_KEY = "__TWO_VISIBILITY_REGRESSION_ENV__";
const HONO_KEY = "__TWO_VISIBILITY_REGRESSION_HONO__";
const globalState = globalThis as Record<string, unknown>;

function baseEnv(overrides: Partial<TestEnv> = {}): TestEnv {
  return {
    APP_URL: APP,
    DISCORD_CLIENT_ID: "synth-client-id",
    DISCORD_CLIENT_SECRET: "synth-client-secret",
    DISCORD_GUILD_ID: "900000000000000001",
    DISCORD_INVITE_URL: "https://discord.gg/synth-invite",
    DISCORD_BOT_TOKEN: "synth-bot-token",
    SESSION_SECRET,
    ...overrides,
  };
}

function setRuntimeEnv(next: TestEnv): void {
  globalState[ENV_KEY] = next;
}

function listKitServerFiles(dir: string, routesRoot: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listKitServerFiles(full, routesRoot));
    } else if (/^\+(?:page\.|layout\.)?server\.(?:ts|js)$/.test(entry.name)) {
      out.push(relative(routesRoot, full).replaceAll("\\", "/"));
    }
  }
  return out.sort();
}

function makeLoadContext(
  href: string,
  locals: Record<string, unknown>,
  params: Record<string, string> = {},
) {
  const headers = new Headers();
  const cookies: CookieJar = {
    get: () => undefined,
    set: () => {},
    delete: () => {},
  };
  const url = new URL(href);
  return {
    headers,
    event: {
      url,
      params,
      request: new Request(url.href),
      locals: { ...locals, requestId: REQUEST_ID },
      cookies,
      setHeaders: (values: Record<string, string>) => {
        for (const [k, v] of Object.entries(values)) headers.set(k, v);
      },
    },
  };
}

async function signedSessionCookie(
  store: SessionStore,
  member: { userId: string; username: string; member: boolean; moderator: boolean },
): Promise<string> {
  const token = newSessionToken();
  await store.create({
    tokenHash: await hashToken(token),
    userId: member.userId,
    username: member.username,
    avatar: null,
    member: member.member,
    moderator: member.moderator,
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
  });
  const header = await serializeSigned(SESSION_COOKIE, token, SESSION_SECRET, {
    path: "/",
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
  });
  return header.split(";")[0] ?? "";
}

async function bundleKitModule<T>(scratch: string, name: string, entryRel: string): Promise<T> {
  const outfile = join(scratch, `${name}.mjs`);
  const webLibRoot = resolve("web/src/lib");
  await build({
    entryPoints: [resolve(entryRel)],
    outfile,
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node24",
    treeShaking: true,
    tsconfigRaw: {
      compilerOptions: {
        target: "ES2022",
        module: "ESNext",
        jsx: "react-jsx",
        jsxImportSource: "hono/jsx",
      },
    },
    plugins: [
      {
        name: "visibility-regression-kit-runtime",
        setup(plugin) {
          plugin.onResolve({ filter: /^#lib\/server\/hono\.ts$/ }, () => ({
            path: "hono-stub",
            namespace: "kit-test",
          }));
          plugin.onResolve({ filter: /^#lib\// }, (args) => ({
            path: resolve(webLibRoot, args.path.slice("#lib/".length)),
          }));
          plugin.onResolve({ filter: /^\$app\/server$/ }, () => ({
            path: "app-server",
            namespace: "kit-test",
          }));
          plugin.onLoad({ filter: /^app-server$/, namespace: "kit-test" }, () => ({
            contents: "export const getRequestEvent = undefined;",
          }));
          plugin.onLoad({ filter: /\/src\/site-page\.ts$/ }, () => ({
            contents: `
              export const installSitePageRenderer = () => {};
              export const renderSitePage = async () => "<!doctype html>";
            `,
          }));
          plugin.onResolve({ filter: /^cloudflare:workers$/ }, () => ({
            path: "workers",
            namespace: "kit-test",
          }));
          plugin.onLoad({ filter: /^workers$/, namespace: "kit-test" }, () => ({
            contents: `
              export const env = new Proxy({}, {
                get(_t, prop) { return globalThis[${JSON.stringify(ENV_KEY)}]?.[prop]; },
                ownKeys() { return Reflect.ownKeys(globalThis[${JSON.stringify(ENV_KEY)}] ?? {}); },
                getOwnPropertyDescriptor(_t, prop) {
                  const target = globalThis[${JSON.stringify(ENV_KEY)}] ?? {};
                  return Reflect.getOwnPropertyDescriptor(target, prop);
                },
              });
              export function waitUntil(p) { Promise.resolve(p).catch(() => {}); }
            `,
            loader: "js",
          }));
          plugin.onResolve({ filter: /^@sveltejs\/kit$/ }, () => ({
            path: "sveltekit",
            namespace: "kit-test",
          }));
          plugin.onLoad({ filter: /^sveltekit$/, namespace: "kit-test" }, () => ({
            contents: `
              export function redirect(status, location) {
                throw Object.assign(new Error("redirect"), { status, location });
              }
              export function error(status, body) {
                const message = typeof body === "string" ? body : (body?.message ?? String(status));
                throw Object.assign(new Error(message), { status, body });
              }
              export function fail(status, data) { return { status, data }; }
            `,
            loader: "js",
          }));
          plugin.onResolve({ filter: /^@sveltejs\/kit\/hooks$/ }, () => ({
            path: "sveltekit-hooks",
            namespace: "kit-test",
          }));
          plugin.onLoad({ filter: /^sveltekit-hooks$/, namespace: "kit-test" }, () => ({
            contents: `
              export function sequence(...handlers) {
                return ({ event, resolve }) => {
                  const run = (index, currentEvent, opts) => {
                    if (index >= handlers.length) return resolve(currentEvent, opts);
                    return handlers[index]({
                      event: currentEvent,
                      resolve: (nextEvent, nextOpts) => run(index + 1, nextEvent, nextOpts ?? opts),
                    });
                  };
                  return run(0, event);
                };
              }
            `,
            loader: "js",
          }));
          plugin.onLoad({ filter: /^hono-stub$/, namespace: "kit-test" }, () => ({
            contents: `
              export function honoFetch(request) {
                const fn = globalThis[${JSON.stringify(HONO_KEY)}];
                return fn ? fn(request) : new Response("hono-fallback", { status: 200 });
              }
            `,
            loader: "js",
          }));
        },
      },
    ],
  });
  return (await import(pathToFileURL(outfile).href)) as T;
}

let scratch = "";
let hooksMod: KitHooksModule;
let profileLoad: KitLoadFn;
let memberPageLoad: KitLoadFn;
let memberListLoad: KitLoadFn;
let memberPatch: KitRequestHandler;
let eventDetailLoad: KitLoadFn;
let eventDetailJsonGet: KitRequestHandler;
let queuePreviewGet: KitRequestHandler;

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), "visibility-regressions-"));
  const [
    hooks,
    profile,
    memberPage,
    memberList,
    memberEndpoint,
    eventDetail,
    eventJson,
    queuePreview,
  ] = await Promise.all([
    bundleKitModule<KitHooksModule>(scratch, "hooks", "web/src/hooks.server.ts"),
    bundleKitModule<{ load: KitLoadFn }>(
      scratch,
      "profile",
      "web/src/routes/profile/+page.server.ts",
    ),
    bundleKitModule<{ load: KitLoadFn }>(
      scratch,
      "member-page",
      "web/src/routes/members/[user]/+page.server.ts",
    ),
    bundleKitModule<{ load: KitLoadFn }>(
      scratch,
      "member-list",
      "web/src/routes/members/+page.server.ts",
    ),
    bundleKitModule<{ PATCH: KitRequestHandler }>(
      scratch,
      "member-patch",
      "web/src/routes/members/[user]/+server.ts",
    ),
    bundleKitModule<{ load: KitLoadFn }>(
      scratch,
      "event-detail",
      "web/src/routes/e/[key]/+page.server.ts",
    ),
    bundleKitModule<{ GET: KitRequestHandler }>(
      scratch,
      "event-json",
      "web/src/routes/events/[key]/+server.ts",
    ),
    bundleKitModule<{ GET: KitRequestHandler }>(
      scratch,
      "queue-preview",
      "web/src/routes/admin/queue/failed/[id]/preview/+server.ts",
    ),
  ]);
  hooksMod = hooks;
  profileLoad = profile.load;
  memberPageLoad = memberPage.load;
  memberListLoad = memberList.load;
  memberPatch = memberEndpoint.PATCH;
  eventDetailLoad = eventDetail.load;
  eventDetailJsonGet = eventJson.GET;
  queuePreviewGet = queuePreview.GET;
}, 60_000);

afterAll(async () => {
  delete globalState[ENV_KEY];
  delete globalState[HONO_KEY];
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

describe("Kit server-route visibility completeness (M03: #1647/#3520)", () => {
  it("classifies every Kit server route file bidirectionally with zero unclassified routes", () => {
    const routesRoot = resolve("web/src/routes");
    const actual = listKitServerFiles(routesRoot, routesRoot);
    const classified = new Map<string, VisibilityClass>();
    for (const [cls, routes] of Object.entries(KIT_ROUTES_BY_VISIBILITY) as Array<
      [VisibilityClass, readonly string[]]
    >) {
      for (const route of routes) {
        expect(classified.has(route), `duplicate route classification: ${route}`).toBe(false);
        classified.set(route, cls);
      }
    }
    expect(actual).toEqual([...classified.keys()].sort());

    for (const file of actual) {
      const cls = classified.get(file);
      if (file.startsWith("admin/")) {
        expect(cls, `${file} must be classified moderator-admin`).toBe("moderator-admin");
      }
      if (
        file.startsWith("profile/") ||
        file.startsWith("members/") ||
        file.startsWith("leaderboards/members/") ||
        file.startsWith("account/games/")
      ) {
        expect(cls, `${file} must be classified member-session`).toBe("member-session");
      }
    }
  });
});

describe("Kit member list admission", () => {
  it.each([
    ["an unreadable session", { status: "unknown" }, { status: 503 }],
    ["a guest", { status: "guest" }, { status: 302, location: "/auth/discord" }],
    [
      "a non-member",
      {
        status: "authenticated",
        session: { userId: OUTSIDER_ID, username: OUTSIDER_NAME, member: false, moderator: false },
      },
      { status: 403 },
    ],
  ])("refuses %s before it opens the database", async (_name, locals, refusal) => {
    const env = baseEnv({});
    const reads = vi.fn();
    Object.defineProperty(env, "ADMIN_DB", { get: reads });
    setRuntimeEnv(env);
    const { event } = makeLoadContext(`${APP}/members?q=a`, locals);
    await expect(memberListLoad(event)).rejects.toMatchObject(refusal);
    expect(reads).not.toHaveBeenCalled();
  });

  it("brings a guest back to the same search after sign-in", async () => {
    setRuntimeEnv(baseEnv({}));
    const { event } = makeLoadContext(`${APP}/members?q=a`, { status: "guest" });
    const set = vi.spyOn(event.cookies, "set");
    await expect(memberListLoad(event)).rejects.toMatchObject({ status: 302 });
    expect(set).toHaveBeenCalledWith(
      LOGIN_INTENDED_COOKIE,
      expect.stringMatching(/^\/members\?q=a\./),
      expect.objectContaining({ httpOnly: true, secure: true, sameSite: "lax" }),
    );
  });
});

describe("Kit hook retired /members/ 404 boundary (M02: #420/#508/#2828)", () => {
  beforeEach(() => {
    setRuntimeEnv(baseEnv({}));
  });

  const emptyCookies: CookieJar = { get: () => undefined, set: () => {}, delete: () => {} };

  it("returns branded 404 with no-store and noindex on /members/ without redirecting", async () => {
    let honoCalls = 0;
    let resolveCalls = 0;
    globalState[HONO_KEY] = () => {
      honoCalls += 1;
      return new Response("unexpected-hono", {
        status: 302,
        headers: { location: "/auth/discord" },
      });
    };

    for (const [method, path] of [
      ["GET", "/members/"],
      ["HEAD", "/members/"],
    ] as const) {
      const response = await hooksMod.handle({
        event: {
          request: new Request(`${APP}${path}`, { method }),
          url: new URL(`${APP}${path}`),
          locals: {},
          route: { id: null },
          isDataRequest: false,
          cookies: emptyCookies,
        },
        resolve: async () => {
          resolveCalls += 1;
          return new Response("unexpected-kit-resolve", { status: 200 });
        },
      });
      expect(response.status, `${method} ${path}`).toBe(404);
      expect(response.headers.get("location")).toBeNull();
      expect(response.headers.get("cache-control")).toBe("no-store, private");
      expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    }
    expect(honoCalls).toBe(0);
    expect(resolveCalls).toBe(0);
  });

  it("keeps /members/:user routed past the retired /members/ 404", async () => {
    let honoCalls = 0;
    globalState[HONO_KEY] = () => {
      honoCalls += 1;
      return new Response("unexpected-hono");
    };
    const response = await hooksMod.handle({
      event: {
        request: new Request(`${APP}/members/${OWNER_ID}`),
        url: new URL(`${APP}/members/${OWNER_ID}`),
        locals: {},
        route: { id: "/members/[user]" },
        isDataRequest: false,
        cookies: emptyCookies,
      },
      resolve: async () => new Response("kit-member-route"),
    });
    expect(await response.text()).toBe("kit-member-route");
    expect(honoCalls).toBe(0);
  });
});

describe("Kit dormant admin queue preview gate (M11: #3016)", () => {
  it("refuses dormant, cross-origin, guest, and non-moderator requests", async () => {
    const store = createMemorySessionStore();
    const memberCookie = await signedSessionCookie(store, {
      userId: VIEWER_ID,
      username: VIEWER_NAME,
      member: true,
      moderator: false,
    });

    setRuntimeEnv(baseEnv({ SESSION_STORE: store }));
    const dormant = await queuePreviewGet({
      request: new Request(`${APP}/admin/queue/failed/42/preview`, { headers: { origin: APP } }),
      params: { id: "42" },
      locals: { requestId: REQUEST_ID },
    });
    expect(dormant.status).toBe(404);
    expect(dormant.headers.get("cache-control")).toBe("private, no-store");
    expect(await dormant.json()).toEqual({ error: "preview_disabled" });

    setRuntimeEnv(
      baseEnv({
        APP_URL: STAGING_APP_URL,
        QUEUE_RECONCILE_PREVIEW_ENABLED: "true",
        QUEUE_RECONCILE_OPERATOR_ID: MOD_ID,
        SESSION_STORE: store,
      }),
    );

    const crossOrigin = await queuePreviewGet({
      request: new Request(`${STAGING_APP_URL}/admin/queue/failed/42/preview`, {
        headers: { origin: OTHER_ORIGIN },
      }),
      params: { id: "42" },
      locals: { requestId: REQUEST_ID },
    });
    expect(crossOrigin.status).toBe(403);
    expect(await crossOrigin.json()).toEqual({ error: "cross_origin" });

    const guest = await queuePreviewGet({
      request: new Request(`${STAGING_APP_URL}/admin/queue/failed/42/preview`, {
        headers: { origin: STAGING_APP_URL },
      }),
      params: { id: "42" },
      locals: { requestId: REQUEST_ID },
    });
    expect([302, 401]).toContain(guest.status);

    const nonMod = await queuePreviewGet({
      request: new Request(`${STAGING_APP_URL}/admin/queue/failed/42/preview`, {
        headers: { origin: STAGING_APP_URL, cookie: memberCookie },
      }),
      params: { id: "42" },
      locals: { requestId: REQUEST_ID },
    });
    expect(nonMod.status).toBe(403);
  });
});

describe.skipIf(!process.env.DATABASE_URL)(
  "Kit member, profile, and event visibility regressions against Postgres",
  () => {
    let fixture: MemberDataFixture;

    beforeAll(async () => {
      const dbUrl = process.env.DATABASE_URL;
      if (!dbUrl) throw new Error("DATABASE_URL is required for Postgres visibility tests");
      fixture = await createMemberDataFixture(dbUrl);
    }, 60_000);

    beforeEach(async () => {
      await fixture.reset();
      await fixture.db.delete(games);
      vi.spyOn(console, "error").mockImplementation(() => {});
      vi.spyOn(console, "warn").mockImplementation(() => {});

      await fixture.db.insert(users).values([
        { id: OWNER_ID, username: OWNER_NAME, avatar: null, member: true },
        { id: VIEWER_ID, username: VIEWER_NAME, avatar: null, member: true },
        { id: MOD_ID, username: MOD_NAME, avatar: null, member: true },
        { id: OUTSIDER_ID, username: OUTSIDER_NAME, avatar: null, member: false },
      ]);
      await fixture.db.insert(profiles).values([
        {
          userId: OWNER_ID,
          bio: "Owner public bio",
          timezone: "UTC",
          leaderboardOptOut: false,
          communityGameSnapshotsOptOut: false,
        },
        {
          userId: VIEWER_ID,
          bio: "Viewer public bio",
          timezone: "UTC",
          leaderboardOptOut: false,
          communityGameSnapshotsOptOut: false,
        },
      ]);
    });

    afterAll(async () => {
      vi.restoreAllMocks();
      if (fixture) await fixture.dispose();
    });

    it("reads owner Community snapshot opt-out without a Steam link on Steam origin and hides it off-origin (M01: #3260)", async () => {
      setRuntimeEnv(baseEnv({ ADMIN_DB: fixture.db, STEAM_LINKING_ENABLED: "true" }));
      const ownerLocals = {
        status: "authenticated",
        session: { userId: OWNER_ID, username: OWNER_NAME, member: true, moderator: false },
      };

      const initial = await profileLoad(makeLoadContext(`${APP}/profile`, ownerLocals).event);
      expect(initial.isOwner).toBe(true);
      expect(initial.steam).toMatchObject({ link: null, communityOptOut: false });

      await fixture.db
        .update(profiles)
        .set({ communityGameSnapshotsOptOut: true })
        .where(eq(profiles.userId, OWNER_ID));

      const optedOut = await profileLoad(makeLoadContext(`${APP}/profile`, ownerLocals).event);
      expect(optedOut.steam).toMatchObject({ link: null, communityOptOut: true });

      const offOrigin = await profileLoad(
        makeLoadContext(`${OTHER_ORIGIN}/profile`, ownerLocals).event,
      );
      expect(offOrigin.steam).toBeUndefined();
    });

    it("keeps private wishlists, delisted entries, alerts, and Steam state owner-only while preserving allowed member views (M05, M07, M08: #26/#1333/#2789/#3247)", async () => {
      const fetchedAt = new Date("2026-10-01T00:00:00.000Z");
      const staleAt = new Date("2026-10-10T00:00:00.000Z");
      await fixture.db.insert(games).values([
        {
          igdbId: 910001,
          slug: ALLOWLISTED_SLUG,
          allowlisted: true,
          name: "Synthetic Open Horizon",
          steamAppId: 440,
          fetchedAt,
          staleAt,
        },
        {
          igdbId: 910002,
          slug: DELISTED_SLUG,
          allowlisted: false,
          name: "Synthetic Delisted Vault",
          steamAppId: 570,
          fetchedAt,
          staleAt,
        },
      ]);
      await fixture.db.insert(memberGameLists).values([
        {
          memberId: OWNER_ID,
          igdbId: 910001,
          list: "wishlist",
          alertBelowCents: 1500,
          alertEmail: true,
          alertDiscord: false,
          alertSetAt: fetchedAt,
        },
        { memberId: OWNER_ID, igdbId: 910002, list: "wishlist" },
      ]);

      setRuntimeEnv(
        baseEnv({
          ADMIN_DB: fixture.db,
          STEAM_LINKING_ENABLED: "true",
          IGDB_GAMES_ENABLED: "true",
          ACCOUNT_GAME_LISTS_ENABLED: "true",
          ACCOUNT_PRICE_ALERTS_ENABLED: "true",
        }),
      );

      const ownerCtx = makeLoadContext(`${APP}/profile`, {
        status: "authenticated",
        session: { userId: OWNER_ID, username: OWNER_NAME, member: true, moderator: false },
      });
      const ownerPayload = await profileLoad(ownerCtx.event);
      expect(ownerCtx.headers.get("cache-control")).toBe("private, no-store");
      expect(ownerPayload.isOwner).toBe(true);
      expect(JSON.stringify(ownerPayload.games)).toContain(ALLOWLISTED_SLUG);
      expect(JSON.stringify(ownerPayload.games)).toContain(DELISTED_SLUG);

      for (const viewer of [
        { userId: VIEWER_ID, username: VIEWER_NAME, member: true, moderator: false },
        { userId: MOD_ID, username: MOD_NAME, member: true, moderator: true },
      ]) {
        const ctx = makeLoadContext(
          `${APP}/members/${OWNER_ID}`,
          { status: "authenticated", session: viewer },
          { user: OWNER_ID },
        );
        const payload = await memberPageLoad(ctx.event);
        expect(ctx.headers.get("cache-control")).toBe("private, no-store");
        expect(payload.isOwner).toBe(false);
        expect(payload.member).toMatchObject({
          id: OWNER_ID,
          username: OWNER_NAME,
          bio: "Owner public bio",
        });
        expect(payload.games).toBeUndefined();
        expect(payload.steam).toBeUndefined();
        const serialized = JSON.stringify(payload);
        expect(serialized).not.toContain(ALLOWLISTED_SLUG);
        expect(serialized).not.toContain(DELISTED_SLUG);
        expect(serialized).not.toContain("alertBelowCents");
        expect(serialized).not.toContain("communityOptOut");
      }

      const outsiderLocals = {
        status: "authenticated",
        session: { userId: OUTSIDER_ID, username: OUTSIDER_NAME, member: false, moderator: false },
      };
      await expect(
        profileLoad(makeLoadContext(`${APP}/profile`, outsiderLocals).event),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        memberPageLoad(
          makeLoadContext(`${APP}/members/${OWNER_ID}`, outsiderLocals, { user: OWNER_ID }).event,
        ),
      ).rejects.toMatchObject({ status: 403 });
    });

    it("enforces auth, self-only ownership, and field allowlist on PATCH /members/:user while allowing valid owner updates (M10: #282/#2789)", async () => {
      const store = createMemorySessionStore();
      setRuntimeEnv(baseEnv({ ADMIN_DB: fixture.db, SESSION_STORE: store }));

      const ownerCookie = await signedSessionCookie(store, {
        userId: OWNER_ID,
        username: OWNER_NAME,
        member: true,
        moderator: false,
      });
      const viewerCookie = await signedSessionCookie(store, {
        userId: VIEWER_ID,
        username: VIEWER_NAME,
        member: true,
        moderator: false,
      });
      const sendPatch = (body: Record<string, unknown>, cookie?: string) =>
        memberPatch({
          request: new Request(`${APP}/members/${OWNER_ID}`, {
            method: "PATCH",
            headers: {
              "content-type": "application/json",
              accept: "application/json",
              ...(cookie ? { cookie } : {}),
            },
            body: JSON.stringify(body),
          }),
          params: { user: OWNER_ID },
          locals: { requestId: REQUEST_ID },
        });

      expect([302, 401]).toContain((await sendPatch({ bio: "guest overwrite" })).status);
      expect((await sendPatch({ bio: "viewer overwrite" }, viewerCookie)).status).toBe(403);
      expect(
        (
          await sendPatch(
            { bio: "ok", user_id: VIEWER_ID, member: true, role: "moderator" },
            ownerCookie,
          )
        ).status,
      ).toBe(422);

      const allowedRes = await sendPatch(
        {
          bio: "Updated owner bio",
          games: ["Synthetic Open Horizon"],
          timezone: "America/Chicago",
        },
        ownerCookie,
      );
      expect(allowedRes.status).toBe(200);
      const saved = await fixture.db.query.profiles.findFirst({
        where: eq(profiles.userId, OWNER_ID),
      });
      expect(saved?.bio).toBe("Updated owner bio");
      expect(saved?.timezone).toBe("America/Chicago");
    });

    it("enforces Kit event detail and event JSON visibility across guest, member, moderator, draft, ended, and cancelled states (M04, M06, M09, M12, M13)", async () => {
      const now = Date.now();
      const upcomingStart = new Date(now + 24 * 60 * 60 * 1000);
      const upcomingEnd = new Date(now + 26 * 60 * 60 * 1000);
      const endedStart = new Date(now - 48 * 60 * 60 * 1000);
      const endedEnd = new Date(now - 46 * 60 * 60 * 1000);

      const inserted = await fixture.db
        .insert(events)
        .values([
          {
            eventKey: PUBLISHED_EVENT_KEY,
            title: "Synthetic Published Raid",
            game: "Synthetic Open Horizon",
            startsAt: upcomingStart,
            endsAt: upcomingEnd,
            status: "published",
            createdBy: OWNER_ID,
          },
          {
            eventKey: ENDED_EVENT_KEY,
            title: "Synthetic Ended Raid",
            game: "Synthetic Open Horizon",
            startsAt: endedStart,
            endsAt: endedEnd,
            status: "published",
            createdBy: OWNER_ID,
          },
          {
            eventKey: DRAFT_EVENT_KEY,
            title: "Synthetic Draft Raid",
            game: "Synthetic Open Horizon",
            startsAt: upcomingStart,
            endsAt: upcomingEnd,
            status: "draft",
            createdBy: MOD_ID,
          },
          {
            eventKey: CANCELLED_EVENT_KEY,
            title: "Synthetic Cancelled Raid",
            game: "Synthetic Open Horizon",
            startsAt: upcomingStart,
            endsAt: upcomingEnd,
            status: "cancelled",
            createdBy: OWNER_ID,
          },
        ])
        .returning({ id: events.id, eventKey: events.eventKey });

      const idByKey = new Map(inserted.map((row) => [row.eventKey, row.id]));
      const requireEventId = (key: string) => {
        const id = idByKey.get(key);
        if (id === undefined) throw new Error(`missing seeded event ${key}`);
        return id;
      };
      await fixture.db.insert(rsvps).values([
        { eventId: requireEventId(PUBLISHED_EVENT_KEY), userId: OWNER_ID, status: "going" },
        { eventId: requireEventId(DRAFT_EVENT_KEY), userId: MOD_ID, status: "going" },
      ]);

      const { voice } = botFeed();
      voice.rooms[0]!.event_key = PUBLISHED_EVENT_KEY;
      voice.rooms[0]!.member_ids = [OWNER_ID, MOD_ID];
      const store = createMemorySessionStore();
      setRuntimeEnv(
        baseEnv({
          ADMIN_DB: fixture.db,
          SESSION_STORE: store,
          ...liveEnv((viewerId) => ({
            rev: "r1",
            eventsRev: "e1",
            facts: factsFor(botFeed({ voice }) as LiveFeed, viewerId),
            freshness: "fresh",
            ageMs: 0,
          })),
        }),
      );

      const loadEvent = (key: string, locals: Record<string, unknown>) =>
        eventDetailLoad(makeLoadContext(`${APP}/e/${key}`, locals, { key }).event);

      const guestPublished = await loadEvent(PUBLISHED_EVENT_KEY, {
        status: "guest",
        session: null,
      });
      expect(guestPublished.voice).toMatchObject({ audience: "guest", snapshot: { count: 5 } });
      const guestSerialized = JSON.stringify(guestPublished);
      expect(guestSerialized).toContain("Synthetic Published Raid");
      expect(guestSerialized).not.toContain(OWNER_ID);
      expect(guestSerialized).not.toContain(OWNER_NAME);
      expect(guestSerialized).not.toContain("createdBy");

      const memberPublished = await loadEvent(PUBLISHED_EVENT_KEY, {
        status: "authenticated",
        session: { userId: VIEWER_ID, username: VIEWER_NAME, member: true, moderator: false },
      });
      expect(memberPublished.voice).toMatchObject({
        audience: "member",
        snapshot: {
          rooms: [{ count: 2, occupants: expect.arrayContaining([{ name: OWNER_NAME }]) }],
        },
      });
      expect(memberPublished.lifeline).toBeDefined();
      expect(JSON.stringify(memberPublished)).toContain(OWNER_NAME);

      const guestEnded = await loadEvent(ENDED_EVENT_KEY, { status: "guest", session: null });
      expect(guestEnded.voice).toBeUndefined();

      for (const locals of [
        { status: "guest", session: null },
        {
          status: "authenticated",
          session: {
            userId: OUTSIDER_ID,
            username: OUTSIDER_NAME,
            member: false,
            moderator: false,
          },
        },
        {
          status: "authenticated",
          session: { userId: VIEWER_ID, username: VIEWER_NAME, member: true, moderator: false },
        },
      ]) {
        await expect(loadEvent(DRAFT_EVENT_KEY, locals)).rejects.toMatchObject({ status: 403 });
      }

      for (const member of [true, false]) {
        const modDraft = await loadEvent(DRAFT_EVENT_KEY, {
          status: "authenticated",
          session: { userId: MOD_ID, username: MOD_NAME, member, moderator: true },
        });
        expect(modDraft.voice).toBeUndefined();
        expect(JSON.stringify(modDraft)).toContain("Synthetic Draft Raid");
      }

      await expect(
        loadEvent(CANCELLED_EVENT_KEY, { status: "guest", session: null }),
      ).rejects.toMatchObject({ status: 410 });
      await expect(
        loadEvent(CANCELLED_EVENT_KEY, {
          status: "authenticated",
          session: { userId: VIEWER_ID, username: VIEWER_NAME, member: true, moderator: false },
        }),
      ).rejects.toMatchObject({ status: 410 });

      const fbShare = await eventDetailJsonGet({
        request: new Request(`${APP}/events/${PUBLISHED_EVENT_KEY}?source=fb_page_event`),
        params: { key: PUBLISHED_EVENT_KEY },
        locals: { requestId: REQUEST_ID },
      });
      expect(fbShare.status).toBe(302);
      expect(fbShare.headers.get("location")).toBe(
        `/e/${PUBLISHED_EVENT_KEY}?source=fb_page_event`,
      );
      expect(fbShare.headers.get("cache-control")).toBe("no-store");

      const guestJson = await eventDetailJsonGet({
        request: new Request(`${APP}/events/${PUBLISHED_EVENT_KEY}`),
        params: { key: PUBLISHED_EVENT_KEY },
        locals: { requestId: REQUEST_ID },
      });
      expect(guestJson.status).toBe(401);

      const memberCookie = await signedSessionCookie(store, {
        userId: VIEWER_ID,
        username: VIEWER_NAME,
        member: true,
        moderator: false,
      });
      const modCookie = await signedSessionCookie(store, {
        userId: MOD_ID,
        username: MOD_NAME,
        member: true,
        moderator: true,
      });

      expect(
        (
          await eventDetailJsonGet({
            request: new Request(`${APP}/events/${DRAFT_EVENT_KEY}`, {
              headers: { cookie: memberCookie },
            }),
            params: { key: DRAFT_EVENT_KEY },
            locals: { requestId: REQUEST_ID },
          })
        ).status,
      ).toBe(403);

      const modDraftJson = await eventDetailJsonGet({
        request: new Request(`${APP}/events/${DRAFT_EVENT_KEY}`, {
          headers: { cookie: modCookie },
        }),
        params: { key: DRAFT_EVENT_KEY },
        locals: { requestId: REQUEST_ID },
      });
      expect(modDraftJson.status).toBe(200);
      expect(modDraftJson.headers.get("x-robots-tag")).toBe("noindex, nofollow");

      expect(
        (
          await eventDetailJsonGet({
            request: new Request(`${APP}/events/${CANCELLED_EVENT_KEY}`, {
              headers: { cookie: memberCookie },
            }),
            params: { key: CANCELLED_EVENT_KEY },
            locals: { requestId: REQUEST_ID },
          })
        ).status,
      ).toBe(410);

      const memberPublishedJson = await eventDetailJsonGet({
        request: new Request(`${APP}/events/${PUBLISHED_EVENT_KEY}`, {
          headers: { cookie: memberCookie },
        }),
        params: { key: PUBLISHED_EVENT_KEY },
        locals: { requestId: REQUEST_ID },
      });
      expect(memberPublishedJson.status).toBe(200);
      expect(await memberPublishedJson.text()).toContain(PUBLISHED_EVENT_KEY);
    });
  },
);
