import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

export async function buildCutoverApps(root) {
  const { buildKitApp } = await import("./kit-fixture-worker.ts");
  const kit = await buildKitApp();
  const outfile = join(root, "cutover.mjs");
  try {
    await build({
      stdin: {
        contents: `
          export { default as worker } from "./src/worker";
          export { databaseOptions } from "./src/db/connection";
          export { pgEventStore } from "./src/jobs/events";
          export { server } from "SERVER";
          export { setEnv } from "cloudflare:workers";
        `,
        resolveDir: process.cwd(),
      },
      outfile,
      bundle: true,
      alias: { SERVER: kit.path },
      tsconfig: join(process.cwd(), "tsconfig.json"),
      packages: "external",
      platform: "node",
      format: "esm",
      target: "node24",
      define: { __TWO_WEB_1033_COMPAT__: "true" },
      plugins: [
        {
          name: "cutover-fixture-bindings",
          setup(bundle) {
            bundle.onResolve({ filter: /^cloudflare:workers$/ }, () => ({
              path: "workers",
              namespace: "cutover-fixture",
            }));
            bundle.onLoad({ filter: /^workers$/, namespace: "cutover-fixture" }, () => ({
              contents: `
              export let env;
              export class WorkerEntrypoint {}
              export class DurableObject {}
              export function setEnv(bindings) { env = bindings; }
              export function waitUntil(promise) { void promise; }
            `,
            }));
            // Pass the injected SQL client through the real hook and /up endpoint
            // in-process. Workerd cannot receive a live Node client as a binding.
            bundle.onResolve({ filter: /\.svelte-kit\/cloudflare\/_worker\.js$/ }, () => ({
              path: "adapter",
              namespace: "cutover-fixture",
            }));
            bundle.onLoad({ filter: /^adapter$/, namespace: "cutover-fixture" }, () => ({
              resolveDir: process.cwd(),
              contents:
                'import { server } from "SERVER"; export default { fetch: request => server.respond(request, {}) };',
            }));
          },
        },
      ],
    });
  } finally {
    kit.cleanup();
  }
  const { worker, server, setEnv, pgEventStore, databaseOptions } = await import(
    pathToFileURL(outfile).href
  );
  await server.init({ env: {} });
  const app = (fetch) => ({
    request(url, init, bindings) {
      setEnv(bindings);
      return fetch(new Request(url, init), bindings);
    },
  });
  return {
    databaseOptions,
    pgEventStore,
    apps: [
      { sha: "root Kit Worker", app: app((request, env) => worker.fetch(request, env)) },
      { sha: "Kit server", app: app((request) => server.respond(request, {})) },
    ],
  };
}

export async function probeCutoverEventSync(pgEventStore, runtime) {
  const eventKey = randomUUID();
  const [event] = await runtime`INSERT INTO events (event_key, title, starts_at, ends_at, status)
    VALUES (${eventKey}, 'Cutover fixture', now(), now() + interval '1 hour', 'published')
    RETURNING id`;
  const store = pgEventStore(runtime);
  const key = randomUUID();
  const now = new Date();
  const prepared = await store.prepareSync(eventKey, key, now);
  assert.equal(prepared?.idempotencyKey, key);
  const claimed = await store.claimSync(prepared, now);
  assert.equal(claimed?.requestAttempts, 1);
  const discordEventId = String(1_000_000_000_000_000_000n + BigInt(event.id));
  await store.completeSync(claimed, discordEventId);
  const [settled] = await runtime`SELECT a.state, e.discord_event_id,
    e.synced_revision = a.revision AS acknowledged
    FROM event_sync_attempts a JOIN events e ON e.id = a.event_id
    WHERE a.idempotency_key = ${key}::uuid`;
  assert.deepEqual(settled, {
    state: "succeeded",
    discord_event_id: discordEventId,
    acknowledged: true,
  });
}
