import { fileURLToPath, URL } from "node:url";
import { build } from "esbuild";
import { beforeAll, beforeEach, expect, it, vi } from "vitest";

const origin = "https://next.example.test";
const flags = { ACCOUNT_PRICE_ALERTS_ENABLED: "true", ACCOUNT_GAME_RETENTION_ENABLED: "true" };
const env = { ...flags, PRICE_ALERT_MAILER: undefined as { fetch: typeof fetch } | undefined };
const seams = globalThis as unknown as { accountGamesSeams: Record<string, unknown> };
const stubs: [RegExp, string][] = [
  [
    /^cloudflare:workers$/,
    `export const env = new Proxy({ APP_URL: "${origin}", SESSION_SECRET: "s", ALERT_STOP_SECRET: "s".repeat(32),
       ACCOUNT_GAME_LISTS_ENABLED: "true", IGDB_GAMES_ENABLED: "true", STEAM_LINKING_ENABLED: "true" },
       { get: (base, key) => globalThis.accountGamesSeams.env[key] ?? base[key] });`,
  ],
  [/src\/admin\/db$/, "export const dbFor = (...a) => globalThis.accountGamesSeams.dbFor(...a);"],
  [
    /src\/games\/account-lists$/,
    `export const accountGameLists = () => globalThis.accountGamesSeams;
    export const alertTracked = (...a) => globalThis.accountGamesSeams.alertTracked(...a);`,
  ],
  [
    /src\/games\/alert-email$/,
    `export const alertEmailStore = () => globalThis.accountGamesSeams;
    export const alertEmailTablePresent = async () => true;`,
  ],
  [
    /src\/kit-session$/,
    "export const resolveRequestSession = (...a) => globalThis.accountGamesSeams.session(...a);",
  ],
  [
    /src\/throttle$/,
    `export const WRITE_THROTTLE_PER_MINUTE = 10;
     export const checkRequestThrottle = (...a) => globalThis.accountGamesSeams.ipGuard(...a);
     export const throttleStore = async () => ({});`,
  ],
  [
    /src\/http\/throttle$/,
    "export const checkWebThrottle = (...a) => globalThis.accountGamesSeams.memberGuard(...a);",
  ],
  [/src\/http\/session$/, "export const storeForEnv = async () => ({});"],
  [/src\/session-role-refresh$/, "export const roleRecheckConfigFor = () => undefined;"],
  [
    /src\/error-responses$/,
    'export const publicRateLimitResponse = (request, ref, seconds) => new Response(null, { status: 429, headers: { "retry-after": String(seconds) } });',
  ],
  [
    /src\/profiles\/form-refusal$/,
    'export const profileFormRefusal = async (request, status) => new Response("refused", { status });',
  ],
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
  Object.assign(env, flags, { PRICE_ALERT_MAILER: undefined });
  seams.accountGamesSeams = {
    env,
    dbFor: vi.fn(async () => null),
    session: vi.fn(async () => ({
      status: "authenticated",
      session: { member: false, userId: "1234567890" },
    })),
    ipGuard: vi.fn(async () => ({ limited: false })),
    memberGuard: vi.fn(async () => ({ limited: false })),
    steamApps: vi.fn(
      async (_memberId: string, slugs: string[]) => new Map(slugs.map((slug) => [slug, "10"])),
    ),
    alertTracked: vi.fn(async () => true),
  };
});

it("keeps enrollment dormant without a relay or retention and permits withdrawal with alerts off", async () => {
  const s = seams.accountGamesSeams;
  const fetch = vi.fn<typeof globalThis.fetch>();
  s.session = vi.fn(async () => ({
    status: "authenticated",
    session: { member: true, userId: "1234567890" },
  }));
  s.dbFor = vi.fn(async () => ({}));
  s.request = vi.fn(async () => null);
  s.stop = vi.fn(async () => true);
  const submit = (body: string) => POST({ request: post(body) });
  const address = "email=player%40example.test";
  for (const settings of [
    {},
    { PRICE_ALERT_MAILER: { fetch }, ACCOUNT_GAME_RETENTION_ENABLED: "false" },
  ]) {
    Object.assign(env, settings);
    expect((await submit(address)).headers.get("location")).toContain("games=not-saved");
    expect(s.dbFor).not.toHaveBeenCalled();
    expect(s.request).not.toHaveBeenCalled();
  }
  env.ACCOUNT_GAME_RETENTION_ENABLED = "true";
  expect((await submit(address)).headers.get("location")).toContain("games=not-saved");
  expect(s.request).toHaveBeenCalledWith("1234567890", "player@example.test");
  expect(fetch).not.toHaveBeenCalled();
  env.ACCOUNT_PRICE_ALERTS_ENABLED = env.ACCOUNT_GAME_RETENTION_ENABLED = "false";
  expect((await submit("email=off")).headers.get("location")).toBe("/profile#account-games");
  expect(s.stop).toHaveBeenCalledWith({ memberId: "1234567890" });
});

const post = (body: BodyInit) =>
  new Request(`${origin}/account/games`, {
    method: "POST",
    body,
    headers: { origin, "content-type": "application/x-www-form-urlencoded" },
    duplex: "half",
  } as RequestInit);

it("rejects an email channel without relay admission and delegates confirmed-consent enforcement", async () => {
  const s = seams.accountGamesSeams;
  s.session = vi.fn(async () => ({
    status: "authenticated",
    session: { member: true, userId: "1234567890" },
  }));
  s.dbFor = vi.fn(async () => ({}));
  s.setAlert = vi.fn(async () => false);
  const both = "game=alpha&alert=5&channel=email&channel=discord";
  const submit = (body: string) => POST({ request: post(body) });
  expect((await submit(both)).headers.get("location")).toContain("games=not-saved");
  expect(s.dbFor).not.toHaveBeenCalled();
  env.PRICE_ALERT_MAILER = { fetch: vi.fn() };
  expect((await submit(both)).headers.get("location")).toContain("games=not-saved");
  expect(s.setAlert).toHaveBeenCalledWith("1234567890", "alpha", {
    belowCents: 500,
    email: true,
    discord: true,
  });
  env.PRICE_ALERT_MAILER = undefined;
  s.setAlert = vi.fn(async () => true);
  expect((await submit("game=alpha&alert=5&channel=discord")).headers.get("location")).toBe(
    "/profile#account-games",
  );
});

it("saves no alert on a Steam app Game Data API does not track, and clears one without asking", async () => {
  const s = seams.accountGamesSeams;
  s.session = vi.fn(async () => ({
    status: "authenticated",
    session: { member: true, userId: "1234567890" },
  }));
  s.dbFor = vi.fn(async () => ({}));
  s.setAlert = vi.fn(async () => true);
  s.alertTracked = vi.fn(async () => false);
  const submit = (body: string) => POST({ request: post(body) });
  expect((await submit("game=alpha&alert=5&channel=discord")).headers.get("location")).toContain(
    "games=not-saved",
  );
  expect(s.steamApps).toHaveBeenCalledWith("1234567890", ["alpha"]);
  expect(s.alertTracked).toHaveBeenCalledWith(null, "10");
  expect(s.setAlert).not.toHaveBeenCalled();
  expect((await submit("game=alpha&alert=off")).headers.get("location")).toBe(
    "/profile#account-games",
  );
  expect(s.alertTracked).toHaveBeenCalledOnce();
  expect(s.setAlert).toHaveBeenCalledWith("1234567890", "alpha", null);
});

it("charges the member bucket after sign-in and before saving a list", async () => {
  const s = seams.accountGamesSeams;
  s.session = vi.fn(async () => ({
    status: "authenticated",
    session: { member: true, userId: "1234567890" },
  }));
  s.memberGuard = vi.fn(async () => ({ limited: true, retryAfter: 31 }));
  const response = await POST({ request: post("game=alpha&list=wishlist") });
  expect(response.status).toBe(429);
  expect(response.headers.get("retry-after")).toBe("31");
  expect(s.ipGuard).toHaveBeenCalledOnce();
  expect(s.memberGuard).toHaveBeenCalledWith(
    expect.anything(),
    "account-games-member:1234567890",
    10,
  );
  expect(s.dbFor).not.toHaveBeenCalled();
});

it("refuses a throttled request before resolving the session", async () => {
  const s = seams.accountGamesSeams;
  s.ipGuard = vi.fn(async () => ({ limited: true, retryAfter: 17 }));
  const request = post("game=alpha&list=wishlist");
  const response = await POST({ request });
  expect(response.status).toBe(429);
  expect(response.headers.get("retry-after")).toBe("17");
  expect(s.ipGuard).toHaveBeenCalledWith(request, expect.anything(), "account-games", 10);
  expect(s.memberGuard).not.toHaveBeenCalled();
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
