import { once } from "node:events";
import { type IncomingMessage, request as httpRequest } from "node:http";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { expect, it } from "vitest";

it("does not cache a partial IGDB recovery after a real Worker disconnect", async () => {
  const bundle = await build({
    stdin: {
      resolveDir: process.cwd(),
      sourcefile: "igdb-disconnect-worker.ts",
      contents: `
        import { serveIgdbImage } from "./src/games/igdb-image-proxy";
        const headers = { "content-type": "image/jpeg" };
        let fetches = 0;
        let disconnected = false;
        let background = 0;

        globalThis.fetch = async (input, { signal }) => {
          if (!String(input).startsWith("https://images.igdb.com/"))
            throw new Error("unexpected fixture URL");
          fetches++;
          if (fetches === 1) {
            return new Promise((_, reject) => {
              signal.addEventListener("abort", () => reject(signal.reason), { once: true });
            });
          }
          if (fetches === 2) {
            return new Response(new ReadableStream({
              start(controller) {
                controller.enqueue(new Uint8Array([1, 2, 3]));
                signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
              },
            }), { headers });
          }
          return new Response(new Uint8Array([1, 2, 3, 4, 5]), { headers });
        };

        export default {
          fetch(request, _env, ctx) {
            if (new URL(request.url).pathname === "/state")
              return Response.json({ fetches, disconnected, background });
            request.signal.addEventListener("abort", () => { disconnected = true; }, { once: true });
            return serveIgdbImage(request, () => caches.open("igdb-images"), (work) => {
              background++;
              ctx.waitUntil(work.finally(() => { background--; }));
            });
          },
        };
      `,
    },
    bundle: true,
    format: "esm",
    write: false,
    platform: "browser",
    target: "es2022",
    conditions: ["workerd", "worker", "browser"],
    external: ["node:*", "cloudflare:*"],
  });
  const host = "127.0.0.1";
  const runtime = new Miniflare(
    convertV4MiniflareOptions({
      host,
      port: 0,
      modules: true,
      script: bundle.outputFiles[0]!.text,
      compatibilityDate: "2026-09-29",
      compatibilityFlags: ["nodejs_compat", "enable_request_signal"],
      unsafeDirectSockets: [{ host, port: 0 }],
      outboundService() {
        throw new Error("IGDB disconnect fixture has no outbound network");
      },
    }),
  );
  try {
    const origin = await runtime.unsafeGetDirectURL();
    expect(origin.hostname).toBe(host);
    const url = new URL("/igdb-images/t_cover_big/co1234.jpg", origin);
    const state = async () => (await fetch(new URL("/state", origin))).json();
    const client = httpRequest(url, { agent: false });
    client.on("error", () => {});
    try {
      const headers = once(client, "response", { signal: AbortSignal.timeout(10_000) });
      client.end();
      const [response] = (await headers) as [IncomingMessage];
      response.on("error", () => {});
      const [firstChunk] = await once(response, "data", { signal: AbortSignal.timeout(5_000) });
      expect(response.statusCode).toBe(200);
      expect([...firstChunk]).toEqual([1, 2, 3]);
      const socket = client.socket;
      if (!socket) throw new Error("fixture response should have a socket before it ends");
      const closed = once(socket, "close", { signal: AbortSignal.timeout(3_000) });
      socket.resetAndDestroy();
      await closed;
      await expect.poll(state, { timeout: 5_000 }).toEqual({
        fetches: 2,
        disconnected: true,
        background: 0,
      });

      const replacement = await fetch(url);
      expect(replacement.status).toBe(200);
      expect([...new Uint8Array(await replacement.arrayBuffer())]).toEqual([1, 2, 3, 4, 5]);
      await expect.poll(state, { timeout: 5_000 }).toEqual({
        fetches: 3,
        disconnected: true,
        background: 0,
      });
      const hit = await fetch(url);
      expect([...new Uint8Array(await hit.arrayBuffer())]).toEqual([1, 2, 3, 4, 5]);
      expect(await state()).toMatchObject({ fetches: 3 });
    } finally {
      client.destroy();
    }
  } finally {
    await runtime.dispose();
  }
}, 25_000);
