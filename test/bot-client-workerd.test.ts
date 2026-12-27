import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

// Node lets a stored global fetch run as a method of another object. workerd
// refuses it with "Illegal invocation", so these senders run in workerd.
describe("bot messages leave the Worker in workerd", () => {
  let mf: Miniflare;
  const received: { action: string; signed: boolean }[] = [];

  beforeAll(async () => {
    const bundle = await build({
      stdin: {
        resolveDir: process.cwd(),
        sourcefile: "bot-client-worker.ts",
        contents: `
          import { botClientFor } from "./src/jobs/worker";
          import { leaderboardPreferenceMirror } from "./src/profiles/leaderboard-preference";
          const env = {
            BOT_ENDPOINT_URL: "https://bot.example.test",
            BOT_KEY_ID: "fixture-key",
            BOT_SHARED_SECRET: "fixture-secret-fixture-secret-0001",
            LEADERBOARD_SYNC_ENABLED: "1",
            DISCORD_GUILD_ID: "100000000000000001",
          };
          const outcome = (promise) => promise.then(
            (result) => ({ ok: true, result }),
            (error) => ({ ok: false, error: error.name, cause: String(error.cause ?? "") }),
          );
          export default {
            async fetch(request) {
              const { pathname } = new URL(request.url);
              if (pathname === "/jobs")
                return Response.json(await outcome(
                  botClientFor(env).assignRole({ userId: "100000000000000002", roleKey: "member" }),
                ));
              if (pathname === "/profile")
                return Response.json(await outcome(
                  leaderboardPreferenceMirror(env)("100000000000000002", {
                    key: crypto.randomUUID(), optedOut: true, expiresAt: Date.now() + 60_000,
                  }),
                ));
              return new Response(null, { status: 404 });
            },
          };
        `,
      },
      bundle: true,
      write: false,
      format: "esm",
      platform: "browser",
      target: "es2022",
      conditions: ["workerd", "worker", "browser"],
      external: ["node:*", "cloudflare:*"],
      plugins: [
        {
          // Neither sender reads the database, and esbuild would pick postgres's Node build.
          name: "no-database",
          setup(plugin) {
            plugin.onResolve({ filter: /^postgres$/ }, () => ({
              path: "postgres",
              namespace: "stub",
            }));
            plugin.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
              contents: `export default function postgres() { throw new Error("no database here"); }`,
            }));
          },
        },
      ],
    });
    mf = new Miniflare(
      convertV4MiniflareOptions({
        modules: true,
        script: bundle.outputFiles![0]!.text,
        compatibilityDate: "2026-09-29",
        compatibilityFlags: ["nodejs_compat"],
        outboundService: async (request: Request) => {
          const body = (await request.json()) as { action: string; opted_out?: boolean };
          received.push({ action: body.action, signed: request.headers.has("X-TWO-Signature") });
          const result =
            body.action === "leaderboard_opt_out"
              ? { opted_out: body.opted_out }
              : { outcome: "assigned" };
          return Response.json({ ok: true, result, request_id: "fixture" });
        },
      }),
    );
    await mf.ready;
  }, 60_000);
  afterAll(async () => {
    await mf?.dispose();
  });

  const run = async (path: string) =>
    (await mf.dispatchFetch(`https://web.example.test${path}`)).json();

  it("delivers a queue job's role message through the jobs Worker's client", async () => {
    expect(await run("/jobs")).toEqual({
      ok: true,
      result: { ok: true, requestId: "fixture", outcome: "assigned" },
    });
    expect(received.at(-1)).toEqual({ action: "role.assign", signed: true });
  });

  it("delivers a profile save's leaderboard choice", async () => {
    expect(await run("/profile")).toEqual({ ok: true });
    expect(received.at(-1)).toEqual({ action: "leaderboard_opt_out", signed: true });
  });
});
