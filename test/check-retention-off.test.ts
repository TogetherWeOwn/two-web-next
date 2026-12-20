import { describe, expect, it } from "vitest";
import { main } from "../ci/check-retention-off.mjs";

const ACCOUNT = "f".repeat(32);
const TOKEN = "fixture-token-LEAK";
const TAG = "c".repeat(40);
const OLD_TAG = "a".repeat(40);
const LIVE = "11111111-1111-4111-8111-111111111111";
const OLD = "22222222-2222-4222-8222-222222222222";
const RAW = "LEAK-raw-provider-body";
const OTHER_VALUE = "LEAK-other-binding-value";
const LEAKS = [ACCOUNT, TOKEN, RAW, OTHER_VALUE, "LEAK-flag-value"];
const NOW = new Date("2026-12-15T08:00:00.000Z");

type Reply = { status?: number; body?: unknown; raw?: string; throws?: boolean };
type World = Record<string, Reply | Reply[]>;

const ok = (result: unknown): Reply => ({ body: { success: true, errors: [], result } });
const flag = (binding: Record<string, unknown>) => ({
  name: "ACCOUNT_GAME_RETENTION_ENABLED",
  ...binding,
});
const deployment = (
  versions: { version_id: string; percentage: number }[],
  created_on = "2026-12-15T07:59:00Z",
) => ({
  id: "33333333-3333-4333-8333-333333333333",
  created_on,
  versions,
});
const version = (bindings: unknown, { id = LIVE, tag = TAG } = {}) =>
  ok({
    id,
    annotations: { "workers/tag": tag },
    metadata: { created_on: "2026-12-15T07:58:00Z" },
    resources: { bindings },
  });

function healthy(): World {
  return {
    "two-web-next-production/schedules": ok({ schedules: [] }),
    "two-web-jobs-production/schedules": ok({
      schedules: [{ cron: "0 0 * * *" }, { cron: "*/10 * * * *" }],
    }),
    "two-web-jobs-production/deployments": ok({
      deployments: [
        deployment([{ version_id: LIVE, percentage: 100 }]),
        deployment([{ version_id: OLD, percentage: 100 }], "2026-12-14T07:59:00Z"),
      ],
    }),
    [`two-web-jobs-production/versions/${LIVE}`]: version([
      { name: "APP_URL", type: "plain_text", text: OTHER_VALUE },
      { name: "SESSION_SECRET", type: "secret_text" },
      flag({ type: "plain_text", text: "false" }),
    ]),
  };
}

async function run(
  world: World,
  { argv = [TAG], env = { CLOUDFLARE_ACCOUNT_ID: ACCOUNT, CLOUDFLARE_API_TOKEN: TOKEN } } = {},
) {
  const lines: string[] = [];
  const calls: { url: string; method: string }[] = [];
  const queues = new Map(
    Object.entries(world).map(([key, value]) => [key, Array.isArray(value) ? [...value] : [value]]),
  );
  const fetchImpl = async (url: string, init: RequestInit = {}) => {
    calls.push({ url, method: init.method ?? "GET" });
    const key = url.replace(
      `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/workers/scripts/`,
      "",
    );
    const queue = queues.get(key);
    const reply = (queue && queue.length > 1 ? queue.shift() : queue?.[0]) ?? {
      status: 404,
      body: { success: false, errors: [{ message: RAW }] },
    };
    if (reply.throws) throw new Error(`connect failed ${url} ${RAW}`);
    return new Response(reply.raw ?? JSON.stringify(reply.body), { status: reply.status ?? 200 });
  };
  const code = await main({
    argv,
    env,
    fetchImpl: fetchImpl as typeof fetch,
    now: () => NOW,
    log: (line) => lines.push(line),
  });
  const output = lines.join("\n");
  for (const leak of LEAKS) expect(output).not.toContain(leak);
  expect(calls.every((call) => call.method === "GET")).toBe(true);
  return { code, output };
}

const withFlag = (binding: Record<string, unknown>): World => ({
  ...healthy(),
  [`two-web-jobs-production/versions/${LIVE}`]: version([
    { name: "APP_URL", type: "plain_text", text: OTHER_VALUE },
    flag(binding),
  ]),
});

describe("retention readback after the Jobs deploy", () => {
  it("passes only when one tagged Jobs version at 100% binds the string false and Jobs alone owns the crons", async () => {
    const { code, output } = await run(healthy());
    expect(code).toBe(0);
    expect(output).toBe(
      `Retention readback 2026-12-15T08:00:00.000Z: two-web-jobs-production version ${LIVE} (tag ${TAG}) serves 100% ` +
        'and binds ACCOUNT_GAME_RETENTION_ENABLED="false"; it owns [*/10 * * * *, 0 0 * * *] and two-web-next-production owns none. ' +
        "This does not show that prunes started by earlier versions have finished.",
    );
  });

  const refusals: [string, World, RegExp][] = [
    [
      "missing binding",
      {
        ...healthy(),
        [`two-web-jobs-production/versions/${LIVE}`]: version([
          { name: "APP_URL", type: "plain_text", text: OTHER_VALUE },
        ]),
      },
      /does not bind/,
    ],
    ["hidden as a secret", withFlag({ type: "secret_text" }), /hides/],
    ["hidden as an inherited binding", withFlag({ type: "inherit" }), /hides/],
    ["hidden as JSON", withFlag({ type: "json", json: false }), /hides/],
    ["enabled", withFlag({ type: "plain_text", text: "true" }), /enables/],
    [
      "any other string",
      withFlag({ type: "plain_text", text: "LEAK-flag-value" }),
      /other than "false"/,
    ],
    ["upper case FALSE", withFlag({ type: "plain_text", text: "FALSE" }), /other than "false"/],
    [
      "duplicate binding",
      {
        ...healthy(),
        [`two-web-jobs-production/versions/${LIVE}`]: version([
          flag({ type: "plain_text", text: "false" }),
          flag({ type: "plain_text", text: "true" }),
        ]),
      },
      /more than once/,
    ],
    [
      "malformed bindings",
      {
        ...healthy(),
        [`two-web-jobs-production/versions/${LIVE}`]: version({ APP_URL: OTHER_VALUE }),
      },
      /bindings are malformed/,
    ],
    [
      "split traffic",
      {
        ...healthy(),
        "two-web-jobs-production/deployments": ok({
          deployments: [
            deployment([
              { version_id: OLD, percentage: 50 },
              { version_id: LIVE, percentage: 50 },
            ]),
          ],
        }),
      },
      /one version at 100%/,
    ],
    [
      "partial percentage",
      {
        ...healthy(),
        "two-web-jobs-production/deployments": ok({
          deployments: [deployment([{ version_id: LIVE, percentage: 90 }])],
        }),
      },
      /one version at 100%/,
    ],
    [
      "no deployments",
      { ...healthy(), "two-web-jobs-production/deployments": ok({ deployments: [] }) },
      /one version at 100%/,
    ],
    [
      "failed Jobs deploy leaves the old version live",
      {
        ...healthy(),
        "two-web-jobs-production/deployments": ok({
          deployments: [deployment([{ version_id: OLD, percentage: 100 }])],
        }),
        [`two-web-jobs-production/versions/${OLD}`]: version(
          [flag({ type: "plain_text", text: "false" })],
          { id: OLD, tag: OLD_TAG },
        ),
      },
      /not tagged with the expected commit/,
    ],
    [
      "stale tag on the live version",
      {
        ...healthy(),
        [`two-web-jobs-production/versions/${LIVE}`]: version(
          [flag({ type: "plain_text", text: "false" })],
          { tag: OLD_TAG },
        ),
      },
      /not tagged with the expected commit/,
    ],
    [
      "version metadata for another id",
      {
        ...healthy(),
        [`two-web-jobs-production/versions/${LIVE}`]: version(
          [flag({ type: "plain_text", text: "false" })],
          { id: OLD },
        ),
      },
      /does not match the deployment/,
    ],
    [
      "deployment changes during the read",
      {
        ...healthy(),
        "two-web-jobs-production/deployments": [
          ok({ deployments: [deployment([{ version_id: LIVE, percentage: 100 }])] }),
          ok({
            deployments: [
              deployment([{ version_id: OLD, percentage: 100 }], "2026-12-15T08:00:00Z"),
            ],
          }),
        ],
      },
      /changed during the readback/,
    ],
    [
      "web owns a cron",
      {
        ...healthy(),
        "two-web-next-production/schedules": ok({ schedules: [{ cron: "0 0 * * *" }] }),
      },
      /two-web-next-production owns cron schedules/,
    ],
    [
      "Jobs lacks the daily cron",
      {
        ...healthy(),
        "two-web-jobs-production/schedules": ok({ schedules: [{ cron: "*/10 * * * *" }] }),
      },
      /does not own exactly the reviewed/,
    ],
    [
      "Jobs script missing",
      {
        ...healthy(),
        "two-web-jobs-production/schedules": {
          status: 404,
          body: { success: false, errors: [{ message: RAW }] },
        },
      },
      /missing script/,
    ],
    [
      "malformed schedules",
      { ...healthy(), "two-web-jobs-production/schedules": ok({ schedules: RAW }) },
      /schedules are malformed/,
    ],
    [
      "access refused",
      {
        ...healthy(),
        "two-web-jobs-production/deployments": {
          status: 403,
          body: { success: false, errors: [{ message: RAW }] },
        },
      },
      /access error reading two-web-jobs-production deployments \(HTTP 403\)/,
    ],
    [
      "unauthorized",
      {
        ...healthy(),
        "two-web-next-production/schedules": {
          status: 401,
          body: { success: false, errors: [{ message: RAW }] },
        },
      },
      /HTTP 401/,
    ],
    [
      "success false with 200",
      {
        ...healthy(),
        [`two-web-jobs-production/versions/${LIVE}`]: {
          body: { success: false, errors: [{ message: RAW }] },
        },
      },
      /access error reading two-web-jobs-production versions \(HTTP 200\)/,
    ],
    [
      "non-JSON body",
      {
        ...healthy(),
        "two-web-jobs-production/deployments": { status: 502, raw: `<html>${RAW}</html>` },
      },
      /cannot read two-web-jobs-production deployments/,
    ],
    [
      "network error",
      { ...healthy(), "two-web-jobs-production/schedules": { throws: true } },
      /cannot read two-web-jobs-production schedules/,
    ],
    [
      "oversized body",
      {
        ...healthy(),
        "two-web-jobs-production/deployments": { raw: `"${RAW}${"x".repeat(1024 * 1024)}"` },
      },
      /cannot read/,
    ],
  ];

  it.each(refusals)("refuses %s without echoing provider data", async (_name, world, reason) => {
    const { code, output } = await run(world);
    expect(code).toBe(1);
    expect(output).toMatch(/^::error::Retention readback 2026-12-15T08:00:00\.000Z refused: /);
    expect(output).toMatch(reason);
  });

  it("refuses bad inputs before any read", async () => {
    expect((await run(healthy(), { argv: ["main"] })).output).toMatch(/full commit SHA/);
    expect(
      (await run(healthy(), { env: { CLOUDFLARE_ACCOUNT_ID: ACCOUNT, CLOUDFLARE_API_TOKEN: "" } }))
        .output,
    ).toMatch(/missing provider read inputs/);
    expect(
      (
        await run(healthy(), {
          env: { CLOUDFLARE_ACCOUNT_ID: "acct", CLOUDFLARE_API_TOKEN: TOKEN },
        })
      ).output,
    ).toMatch(/missing provider read inputs/);
  });

  it("reports an unexpected failure without its message", async () => {
    const lines: string[] = [];
    const code = await main({
      argv: [TAG],
      env: { CLOUDFLARE_ACCOUNT_ID: ACCOUNT, CLOUDFLARE_API_TOKEN: TOKEN },
      fetchImpl: (() => {
        throw new TypeError(RAW);
      }) as unknown as typeof fetch,
      now: () => NOW,
      log: (line) => lines.push(line),
      root: "/nonexistent",
    });
    expect(code).toBe(1);
    expect(lines.join("\n")).toBe(
      "::error::Retention readback 2026-12-15T08:00:00.000Z refused: unexpected error while reading metadata",
    );
  });
});
