import { expect, it, vi } from "vitest";
import { dispatchHookRequest } from "../src/route-ownership";
import { createMemorySessionStore } from "../src/sessions";
import { env as baseEnv, cookieFor, MEMBER, MODERATOR } from "./helpers/member-data";

const appUrl = "http://127.0.0.1:8787";
const index = "/admin/game-reviews";
const decision = `${index}/00000000-0000-4000-8000-000000000001`;
const sessions = createMemorySessionStore();
const on = { GAME_REVIEWS_ENABLED: "true", IGDB_GAMES_ENABLED: "true" };
const workers = vi.hoisted(() => ({ env: {} as Record<string, unknown> }));
vi.mock("cloudflare:workers", () => workers);
// The real Kit bindings, loaded untyped: their `./$types` exist only in the web build.
const binding = (dir: string) =>
  import(/* @vite-ignore */ new URL(`../web/src/routes${dir}/+server.ts`, import.meta.url).href);

it.each([
  { name: "member decision", path: decision, method: "POST", actor: MEMBER, status: 403 },
  { name: "member queue read", path: index, method: "GET", actor: MEMBER, status: 403 },
  { name: "review flag off", path: decision, method: "POST", flags: { GAME_REVIEWS_ENABLED: "" } },
  { name: "games flag off", path: index, method: "GET", flags: { IGDB_GAMES_ENABLED: "false" } },
  { name: "foreign Origin", path: decision, method: "POST", origin: "https://x.test", status: 403 },
  { name: "moderator HEAD, no database", path: index, method: "HEAD", status: 503 },
])("routes the review queue: $name", async ({ path, method, actor = MODERATOR, ...test }) => {
  const env = { ...baseEnv, ...on, ...test.flags, APP_URL: appUrl, KIT_ROUTE_ADMIN: "true" };
  const bindings = { ...env, SESSION_STORE: sessions, THROTTLE_STORE: vi.fn(async () => null) };
  const url = new URL(path, appUrl);
  const cookie = await cookieFor(sessions, actor);
  const request = new Request(url, {
    method,
    headers: { host: url.host, origin: test.origin ?? appUrl, cookie },
    body: method === "POST" ? "{}" : null,
  });
  workers.env = bindings;
  const { GET, POST } = await binding(method === "POST" ? `${index}/[id]` : index);
  const resolve = vi.fn(async (event: object) => (POST ?? GET)(event));
  const honoFetch = vi.fn(async () => new Response(null, { status: 418 }));
  const response = await dispatchHookRequest(
    { request, url, route: { id: path === index ? index : `${index}/[id]` }, locals: {} },
    {
      appUrl,
      admin: { env: env as never, completeForm: () => Promise.reject(new Error()) as never },
      honoFetch,
      resolve: resolve as never,
    },
  );
  expect(honoFetch).not.toHaveBeenCalled();
  expect(response.status).toBe(test.status ?? 404);
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(resolve).toHaveBeenCalledTimes(test.origin ? 0 : 1);
  if (method === "HEAD") expect(await response.text()).toBe("");
});
