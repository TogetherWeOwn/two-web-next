import { afterEach, expect, it, vi } from "vitest";
import app from "./app";
import { env } from "./helpers/member-data";

const bindings = {
  ...env,
  OPS_CONTROL_TOKEN: "synthetic-control-bearer".padEnd(32, "x"),
  BOT_ENDPOINT_URL: "https://bot.example.test",
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function readAfterOneSecond(client, secondRetryMs) {
  vi.useFakeTimers({ toFake: ["Date"] });
  const start = Date.now();
  const bot = vi.fn(async () =>
    Response.json({ epoch: 7, overrides: {}, baseline: {}, enforcement: "off" }),
  );
  vi.stubGlobal("fetch", bot);

  function read(method, token = bindings.OPS_CONTROL_TOKEN) {
    return app.request(
      "/admin/ops-overrides",
      {
        method,
        headers: {
          origin: env.APP_URL,
          authorization: `Bearer ${token}`,
          "cf-connecting-ip": client,
        },
      },
      bindings,
    );
  }

  for (let i = 0; i < 10; i++) {
    expect((await read("GET", "wrong")).status).toBe(401);
  }
  for (const ms of [300, secondRetryMs]) {
    vi.setSystemTime(start + ms);
    const retry = await read("HEAD");
    expect(retry.status).toBe(429);
    expect(retry.headers.get("retry-after")).toBe("1");
  }
  expect(bot).not.toHaveBeenCalled();

  vi.setSystemTime(start + 1000);
  const head = await read("HEAD");
  const get = await read("GET");
  return { head: head.status, get: get.status, botCalls: bot.mock.calls.length };
}

it("control: admits HEAD and GET at one second after retries at 300 and 800 ms", async () => {
  const result = await readAfterOneSecond("192.0.2.1", 800);
  expect(result).toEqual({ head: 200, get: 200, botCalls: 2 });
});

it("bug 69afcaa2: admits HEAD and GET at one second after retries at 300 and 900 ms", async () => {
  const result = await readAfterOneSecond("192.0.2.2", 900);
  expect(result).toEqual({ head: 200, get: 200, botCalls: 2 });
});
