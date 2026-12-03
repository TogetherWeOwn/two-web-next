import { fileURLToPath, URL } from "node:url";
import { build } from "esbuild";
import { expect, it } from "vitest";

const ORIGIN = "https://next.example.test";
const route = "../web/src/routes/game-reviews/[slug]/form/+server.ts";

it("binds the Kit form POST and refuses a foreign Origin before any session read", async () => {
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL(route, import.meta.url))],
    bundle: true,
    format: "esm",
    platform: "node",
    external: ["cloudflare:sockets"],
    write: false,
    plugins: [
      {
        name: "review-form-env",
        setup(b) {
          b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: "env", namespace: "f" }));
          b.onLoad({ filter: /^env$/, namespace: "f" }, () => ({
            contents: "export const env = globalThis.__reviewFormEnv;",
          }));
        },
      },
    ],
  });
  let sessionReads = 0;
  const fixtureEnv = {
    APP_URL: ORIGIN,
    GAME_REVIEWS_ENABLED: "true",
    IGDB_GAMES_ENABLED: "true",
    get SESSION_SECRET() {
      sessionReads++;
      return "fixture-secret";
    },
  };
  (globalThis as Record<string, unknown>).__reviewFormEnv = fixtureEnv;
  const bundle = Buffer.from(outputFiles[0]!.contents).toString("base64");
  const { POST } = await import(`data:text/javascript;base64,${bundle}`);
  const submit = async (origin: string) => {
    const request = new Request(`${ORIGIN}/game-reviews/hades/form`, {
      method: "POST",
      body: new URLSearchParams({ action: "delete" }),
      headers: { origin, cookie: "__Host-two_session=not-signed" },
    });
    const response: Response = await POST({ request });
    return [response.status, response.headers.get("location")];
  };
  expect(await submit("https://x.test")).toEqual([303, "/games/hades?review=403#reviews"]);
  expect(sessionReads).toBe(0);
  expect(await submit(ORIGIN)).toEqual([303, "/games/hades?review=401#reviews"]);
  expect(sessionReads).toBe(1);
  fixtureEnv.GAME_REVIEWS_ENABLED = "false";
  expect(await submit(ORIGIN)).toEqual([404, null]);
  expect(sessionReads).toBe(1);
});
