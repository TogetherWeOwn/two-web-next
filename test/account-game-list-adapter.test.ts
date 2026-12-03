import { fileURLToPath, URL } from "node:url";
import { build } from "esbuild";
import { beforeAll, beforeEach, expect, it, vi } from "vitest";

// Drives the production Kit adapter (web/src/routes/account/games/+server.ts)
// with its session, throttle and database seams replaced by spies.
const origin = "https://next.example.test";
const seams = globalThis as unknown as { accountGamesSeams: Record<string, unknown> };
const stubs: [RegExp, string][] = [
  [/^cloudflare:workers$/, "export const env = globalThis.accountGamesSeams.env;"],
  [/src\/admin\/db$/, "export const dbFor = (...a) => globalThis.accountGamesSeams.dbFor(...a);"],
  [
    /src\/kit-session$/,
    "export const resolveRequestSession = (...a) => globalThis.accountGamesSeams.session(...a);",
  ],
  [
    /src\/throttle$/,
    `export const WRITE_THROTTLE_PER_MINUTE = 10;
     export const throttleGuard = (...a) => globalThis.accountGamesSeams.ipGuard(...a);
     export const throttleStore = async () => ({});`,
  ],
  [/src\/http\/throttle$/, "export const checkWebThrottle = async () => ({ limited: false });"],
  [/src\/http\/session$/, "export const storeForEnv = async () => ({});"],
  [/src\/session-role-refresh$/, "export const roleRecheckConfigFor = () => undefined;"],
  [/src\/errors$/, "export const rateLimitExceeded = () => new Response(null, { status: 429 });"],
  [
    /src\/http\/signed-cookie$/,
    `export const signedCookiePairs = () => new Map([["s", "t"]]);
     export const verifySignedCookie = async () => "token";`,
  ],
  [/src\/sessions$/, "export const isValidSessionToken = () => true;"],
  [/steam\/sync$/, "export const steamSyncEnabled = (e) => e.STEAM_LINKING_ENABLED === 'true';"],
];

let POST: (event: { request: Request }) => Promise<Response>;
beforeAll(async () => {
  const entry = new URL("../web/src/routes/account/games/+server.ts", import.meta.url);
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(entry)],
    bundle: true,
    format: "esm",
    platform: "node",
    tsconfigRaw: { compilerOptions: {} },
    write: false,
    plugins: [
      {
        name: "account-games-adapter",
        setup(b) {
          stubs.forEach(([filter], i) =>
            b.onResolve({ filter }, () => ({ path: String(i), namespace: "stub" })),
          );
          b.onLoad({ filter: /.*/, namespace: "stub" }, ({ path }) => ({
            contents: stubs[Number(path)]![1],
            loader: "js",
          }));
        },
      },
    ],
  });
  const code = Buffer.from(outputFiles[0]!.contents).toString("base64");
  ({ POST } = await import(`data:text/javascript;base64,${code}`));
});

beforeEach(() => {
  seams.accountGamesSeams = {
    env: {
      APP_URL: origin,
      SESSION_SECRET: "s",
      ACCOUNT_GAME_LISTS_ENABLED: "true",
      IGDB_GAMES_ENABLED: "true",
      STEAM_LINKING_ENABLED: "true",
    },
    dbFor: vi.fn(async () => null),
    session: vi.fn(async () => ({
      status: "authenticated",
      session: { member: false, userId: "1234567890" },
    })),
    ipGuard: vi.fn(async () => undefined),
  };
});

const post = (body: BodyInit) =>
  new Request(`${origin}/account/games`, {
    method: "POST",
    body,
    headers: { origin, "content-type": "application/x-www-form-urlencoded" },
    duplex: "half",
  } as RequestInit);

it("refuses a throttled request before resolving the session", async () => {
  const s = seams.accountGamesSeams;
  s.ipGuard = vi.fn(async () => new Response(null, { status: 429 }));
  expect((await POST({ request: post("game=alpha&list=wishlist") })).status).toBe(429);
  expect(s.session).not.toHaveBeenCalled();
  expect(s.dbFor).not.toHaveBeenCalled();
});

it("refuses a signed-in non-member with 403 before any catalog lookup", async () => {
  const s = seams.accountGamesSeams;
  expect((await POST({ request: post("game=alpha&list=wishlist") })).status).toBe(403);
  expect(s.session).toHaveBeenCalledOnce();
  expect(s.dbFor).not.toHaveBeenCalled();
});

it("cancels a streamed body that passes the cap without a length", async () => {
  const s = seams.accountGamesSeams;
  const cancel = vi.fn();
  const chunk = new TextEncoder().encode(`game=alpha&list=wishlist&pad=${"x".repeat(600)}`);
  const body = new ReadableStream({ pull: (c) => c.enqueue(chunk), cancel });
  const response = await POST({ request: post(body) });
  expect(response.headers.get("location")).toBe("/profile?games=not-saved#account-games");
  expect(cancel).toHaveBeenCalled();
  expect(s.ipGuard).not.toHaveBeenCalled();
});
