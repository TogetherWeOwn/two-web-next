import { fileURLToPath } from "node:url";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { build } from "esbuild";
import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import { alertEmailToken, openAlertEmailToken } from "../src/games/alert-email";
import {
  ALERT_STOP_PATH,
  alertStopKey,
  kitAlertStopFamily,
  sealAlertStop,
} from "../src/games/alert-stop";
import { dispatchHookRequest } from "../src/route-ownership";

const secret = "local-alert-stop-fixture".repeat(2);
const execute = vi.fn<(_query: SQL) => Promise<unknown[]>>(async () => []);
const db = {
  execute,
  transaction: (run: (tx: { execute: typeof execute }) => Promise<unknown>) => run({ execute }),
};
const dbFor = vi.fn(async (): Promise<typeof db | null> => db);
const endpoint = `https://next.example.test${ALERT_STOP_PATH}`;
const member = "900000000000001398";
const confirm = vi.fn(async (_id: string) => true);
const stop = vi.fn(async (_owner: { id: string }) => true);
const email = { alertEmailStore: () => ({ confirm, stop }), openAlertEmailToken };
const env = {
  ALERT_STOP_SECRET: secret,
  ACCOUNT_PRICE_ALERTS_ENABLED: undefined as string | undefined,
  ACCOUNT_GAME_RETENTION_ENABLED: undefined as string | undefined,
};
const fixture = { dbFor, email, env };
const globals = globalThis as typeof globalThis & { alertStopFixture?: typeof fixture };
type RequestEvent = { request: Request; url: URL; setHeaders: typeof setHeaders };
const setHeaders = vi.fn<(headers: Record<string, string>) => void>();
let page: {
  load(event: RequestEvent): Promise<unknown>;
  actions: { default(event: RequestEvent): Promise<unknown> };
};
let token: string;
let foreign: string;

beforeAll(async () => {
  token = await sealAlertStop((await alertStopKey(secret))!, member);
  foreign = await sealAlertStop((await alertStopKey(secret + "other deployment"))!, member);
  const { outputFiles } = await build({
    entryPoints: [
      fileURLToPath(new URL("../web/src/routes/alerts/stop/+page.server.ts", import.meta.url).href),
    ],
    bundle: true,
    format: "esm",
    platform: "node",
    tsconfigRaw: { compilerOptions: {} },
    write: false,
    plugins: [
      {
        name: "alert-stop-fixtures",
        setup(plugin) {
          plugin.onResolve(
            {
              filter:
                /^(?:cloudflare:workers|@sveltejs\/kit)$|src\/(?:admin\/db|games\/alert-email)$/,
            },
            ({ path }) => ({
              path,
              namespace: "fixture",
            }),
          );
          plugin.onLoad({ filter: /.*/, namespace: "fixture" }, ({ path }) => ({
            contents:
              {
                "cloudflare:workers": "export const { env } = globalThis.alertStopFixture;",
                "@sveltejs/kit": "export const fail = (status, data) => ({ status, data });",
              }[path] ??
              (path.endsWith("/alert-email")
                ? "export const {alertEmailStore, openAlertEmailToken} = globalThis.alertStopFixture.email;"
                : "export const { dbFor } = globalThis.alertStopFixture;"),
          }));
        },
      },
    ],
  });
  globals.alertStopFixture = fixture;
  try {
    page = await import(
      `data:text/javascript;base64,${Buffer.from(outputFiles[0]!.contents).toString("base64")}`
    );
  } finally {
    delete globals.alertStopFixture;
  }
});

beforeEach(() => {
  vi.clearAllMocks();
  env.ACCOUNT_GAME_RETENTION_ENABLED = undefined;
  env.ACCOUNT_PRICE_ALERTS_ENABLED = undefined;
});

it("owns public GET and POST only when the stop secret is configured", () => {
  expect(kitAlertStopFamily({}).flag).toBeUndefined();
  expect(kitAlertStopFamily({ ALERT_STOP_SECRET: "short" }).flag).toBeUndefined();
  expect(kitAlertStopFamily({ ALERT_STOP_SECRET: secret })).toEqual({
    flag: "true",
    routes: ["GET", "POST"].map((method) => ({
      method,
      path: ALERT_STOP_PATH,
      enabled: true,
      reads: "public",
    })),
  });
});

it("validates GET without reading or writing the DB, and returns only validity and token", async () => {
  const load = (t: string) => page.load(event(new Request(`${endpoint}?t=${t}`)));
  expect(await load(token)).toEqual({ valid: true, token });
  expect(await load(foreign)).toEqual({ valid: false, token: null });
  expect(setHeaders).toHaveBeenCalledWith({ "cache-control": "no-store, private" });
  expect(dbFor).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
});

const event = (request: Request) => ({ request, url: new URL(request.url), setHeaders });
const post = (body: URLSearchParams) =>
  page.actions.default(event(new Request(endpoint, { method: "POST", body })));

it("only withdraws consent on POST, even with both alert flags unset", async () => {
  const id = crypto.randomUUID();
  const token = await alertEmailToken(secret, id);
  const params = new URLSearchParams({ unsubscribe: token });
  expect(await page.load(event(new Request(`${endpoint}?${params}`)))).toEqual({
    valid: true,
    token,
    purpose: "unsubscribe",
  });
  expect(dbFor).not.toHaveBeenCalled();
  expect(await post(params)).toEqual({ unsubscribed: true });
  expect(stop).toHaveBeenCalledWith({ id });
  stop.mockResolvedValueOnce(false);
  expect(await post(params)).toEqual({ status: 400, data: { invalid: true } });
});

it("only confirms on POST with retention enabled and an unexpired, unused token", async () => {
  const id = crypto.randomUUID();
  const token = await alertEmailToken(secret, id, new Date(Date.now() + 60_000));
  const params = new URLSearchParams({ confirm: token });
  expect(await post(params)).toMatchObject({ status: 400 });
  env.ACCOUNT_PRICE_ALERTS_ENABLED = "true";
  env.ACCOUNT_GAME_RETENTION_ENABLED = "true";
  const expired = await alertEmailToken(secret, id, new Date(Date.now() - 1));
  expect(await post(new URLSearchParams({ confirm: expired }))).toMatchObject({ status: 400 });
  expect(await page.load(event(new Request(`${endpoint}?${params}`)))).toEqual({
    valid: true,
    token,
    purpose: "confirm",
  });
  expect(dbFor).not.toHaveBeenCalled();
  expect(await post(params)).toEqual({ confirmed: true });
  expect(confirm).toHaveBeenCalledWith(id);
  confirm.mockResolvedValueOnce(false);
  expect(await post(params)).toMatchObject({ status: 400 });
});

it("refuses invalid, foreign, missing, duplicate and oversized form tokens before the DB", async () => {
  for (const body of [
    "t=invalid",
    `t=${foreign}`,
    "",
    `t=${token}&t=${token}`,
    `t=${token}&x=1`, // within 128 bytes: refused for the extra field alone
    `t=${token}&x=${"a".repeat(128)}`,
  ]) {
    expect(await post(new URLSearchParams(body))).toEqual({ status: 400, data: { invalid: true } });
  }
  expect(dbFor).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
});

it.each([false, true])(
  "stops only the member sealed in the token with the email table present: %s",
  async (present) => {
    execute.mockResolvedValueOnce([{ present }]);
    expect(await post(new URLSearchParams({ t: token }))).toEqual({ stopped: true });
    expect(setHeaders).toHaveBeenCalledWith({ "cache-control": "no-store, private" });
    const writes = execute.mock.calls.slice(1).map(([query]) => new PgDialect().sqlToQuery(query));
    expect(writes).toHaveLength(present ? 2 : 1);
    if (present)
      expect(writes[0]).toMatchObject({
        sql: expect.stringContaining('DELETE FROM "member_alert_emails"'),
        params: [member],
      });
    const update = writes.at(-1)!;
    expect(update.sql).toContain("WHERE member_id = $1");
    expect(update.params).toEqual([member]);
  },
);

it("returns 503 when the DB is missing", async () => {
  dbFor.mockResolvedValueOnce(null);
  expect(await post(new URLSearchParams({ t: token }))).toEqual({
    status: 503,
    data: { unavailable: true },
  });
  expect(execute).not.toHaveBeenCalled();
});

// Through the real hook dispatch: Kit owns the page only with the secret set,
// and the same-origin gate refuses a POST before the action can run.
it.each([
  ["GET", secret, {}, 200],
  ["GET", undefined, {}, 404],
  ["POST", secret, { origin: "https://next.example.test" }, 200],
  ["POST", undefined, { origin: "https://next.example.test" }, 404],
  ["POST", secret, { origin: "https://evil.example" }, 403],
  ["POST", secret, {}, 403],
  ["HEAD", secret, {}, 200],
] as const)("hook %s with secret %s and %o answers %i", async (method, key, headers, status) => {
  const request = new Request(`${endpoint}?t=x`, { method, headers });
  const route = vi.fn(async () => new Response("kit"));
  const honoFetch = vi.fn(async () => new Response("Not found", { status: 404 }));
  const response = await dispatchHookRequest(
    {
      request,
      url: new URL(request.url),
      route: { id: ALERT_STOP_PATH },
      isDataRequest: false,
      locals: {},
    },
    {
      appUrl: "https://next.example.test",
      apiFamilies: [kitAlertStopFamily({ ALERT_STOP_SECRET: key })],
      honoFetch,
      resolve: route,
    },
  );
  expect(response.status).toBe(status);
  expect(route).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
  if (status === 200) expect(response.headers.get("referrer-policy")).toBe("strict-origin");
});

it("leaves __data.json requests to Hono", async () => {
  const request = new Request(`${endpoint}/__data.json?t=x`);
  const route = vi.fn(async () => new Response("kit"));
  const honoFetch = vi.fn(async () => new Response("Not found", { status: 404 }));
  const event = { request, url: new URL(request.url), route: { id: ALERT_STOP_PATH } };
  const families = [kitAlertStopFamily({ ALERT_STOP_SECRET: secret })];
  const deps = { appUrl: "https://next.example.test", apiFamilies: families, honoFetch };
  const response = await dispatchHookRequest(
    { ...event, isDataRequest: true, locals: {} },
    { ...deps, resolve: route },
  );
  expect(response.status).toBe(404);
  expect(route).not.toHaveBeenCalled();
});
