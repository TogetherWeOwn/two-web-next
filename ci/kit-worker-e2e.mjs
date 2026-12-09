#!/usr/bin/env node
// Exercise the adapter-generated Kit Worker on loopback with the disposable CI
// database. This must never inherit the preview config's Hyperdrive binding.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isLoopbackHostname } from "../lib/loopback-hosts.mjs";
import { KIT_RUN_WORKER_FIRST } from "./kit-asset-routing.mjs";
import { STAGING_STATIC_DOCUMENT_READY } from "../src/kit-staging-static.ts";
import { prepareAdminDuplicateProbe } from "./fixtures/kit-admin-duplicate.mjs";
import { assertAdminEventRosterParity } from "./fixtures/kit-admin-event-roster.mjs";
import {
  assertFeaturedLegacyRedirects,
  assertFeaturedUnpublishParity,
  assertInstalledJoinAttemptDetail,
  assertKitAdminServing,
  assertKitAttendanceDisabled,
  assertKitQueuePreviewServing,
  assertMixedAdminAuthRollback,
  prepareAdminFixture,
  prepareAdminLifecycleFixture,
} from "./fixtures/kit-admin-serving.mjs";
import {
  assertKitAdminRsvpControls,
  prepareAdminRsvpFixture,
} from "./fixtures/kit-admin-rsvp-controls.mjs";
import { assertEventReadsParity } from "./fixtures/kit-event-reads-parity.mjs";
import { assertEventCreateFormParity } from "./fixtures/kit-event-create-form-parity.mjs";
import { assertFeaturedDeleteParity } from "./fixtures/kit-featured-delete-parity.mjs";
import { assertOfferRecovery } from "./fixtures/kit-offer-recovery.mjs";
import { assertResponseContracts } from "./fixtures/kit-response-contracts.mjs";
import { assertStaticFeedParity } from "./fixtures/kit-static-feed-parity.mjs";
import {
  cleanUpWorkers,
  stopCompletedWorkers,
  stopWorker,
  withPublicVoiceBrowserWorkers,
  withWorkerCleanup,
} from "./fixtures/kit-worker-lifecycle.mjs";
import { startLoopbackWorker, tail } from "./kit-worker-loopback.mjs";
import { expectedMarkerFor, kitHomeHeadingText } from "./kit-parity-gates.mjs";
import { STAGING_ORIGIN } from "./operator-constants.mjs";
import { FIXTURE_SECRETS } from "./parity/fixture.mjs";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const web = join(repo, "web");
const honoAssets = join(repo, "public");
const databaseUrl = process.env.KIT_WORKER_TEST_DATABASE_URL;

async function workerOutput(args) {
  if (args.length === 0) {
    const assets = join(web, ".svelte-kit/cloudflare");
    return { worker: join(assets, "_worker.js"), assets };
  }
  assert.deepEqual(args, ["--installed-output"], "unexpected Kit Worker fixture arguments");
  const { prepareInstalledKitWorker } = await import("./kit-worker-installed-output.mjs");
  return prepareInstalledKitWorker(repo);
}

function requireDisposableDatabase(value) {
  if (!value)
    throw new Error("KIT_WORKER_TEST_DATABASE_URL must point to a disposable local Postgres");
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("KIT_WORKER_TEST_DATABASE_URL must be a valid Postgres URL");
  }
  if (!["postgres:", "postgresql:"].includes(url.protocol)) {
    throw new Error("Kit Worker fixture accepts only a Postgres URL");
  }
  if (!isLoopbackHostname(url.hostname)) {
    throw new Error("Kit Worker fixture accepts only loopback Postgres hosts");
  }
}

async function listen(child, origin, getLog) {
  const { readiness, waitForReadiness } = workers.find((worker) => worker.child === child);
  const failure = await (readiness ?? waitForReadiness());
  if (failure) throw failure.error;
  if (child.exitCode === null && child.signalCode === null) return;
  throw new Error(`Wrangler exited after readiness at ${origin}:\n${tail(getLog())}`);
}

requireDisposableDatabase(databaseUrl);
const args = process.argv.slice(2);
const eventBenchmarkOnly = args.length === 1 && args[0] === "--event-read-benchmark";
if (eventBenchmarkOnly) args.pop();
// Pull request qualification opts in to the public-voice browser proof.
const mode = args.length === 2 && args[0] === "--installed-output" ? args[1] : undefined;
const installedBrowser = mode === "--public-voice-browser";
const installedAdminRsvp = mode === "--moderator-rsvp-only";
const liveSocketOnly = mode === "--live-socket-only";
if (installedBrowser || installedAdminRsvp || liveSocketOnly) args.pop();
const { worker, assets } = await workerOutput(args);
const scratch = await mkdtemp(
  join(process.env.PAPERCLIP_RUN_SCRATCH_DIR ?? tmpdir(), "kit-worker-e2e-"),
);
const wrangler = join(web, "node_modules/.bin/wrangler");
const workers = [];
const starting = new Set();
const startup = new AbortController();

// Start one loopback Worker. The generated Kit Worker and the direct Hono
// Worker (src/worker.ts, the same app Kit's catch-all forwards to) share the
// fixture database and vars within each pair.
function startWorker(
  name,
  main,
  assetsDirectory,
  sessionSecret,
  vars,
  liveHub = false,
  { reportPhase, deferHttpReadiness = false } = {},
) {
  const bound = startLoopbackWorker(
    name,
    (port, origin) =>
      launchWorker(name, main, assetsDirectory, sessionSecret, vars, liveHub, port, origin),
    workers,
    { signal: startup.signal, reportPhase, deferHttpReadiness },
  ).finally(() => starting.delete(bound));
  starting.add(bound);
  return bound;
}

async function launchWorker(
  name,
  main,
  assetsDirectory,
  sessionSecret,
  vars,
  liveHub,
  port,
  origin,
) {
  const config = join(scratch, `${name}.wrangler.jsonc`);
  const configBody = {
    name: `two-web-${name}-ci-fixture`,
    main,
    compatibility_date: "2026-09-29",
    compatibility_flags: ["nodejs_compat"],
    // Kit Workers use the deployed edge routing; Hono serves public/ itself.
    assets: {
      directory: assetsDirectory,
      binding: "ASSETS",
      run_worker_first: assetsDirectory === honoAssets || KIT_RUN_WORKER_FIRST,
    },
    ...(liveHub
      ? {
          durable_objects: { bindings: [{ name: "DISCORD_LIVE_HUB", class_name: "LiveGuildHub" }] },
          migrations: [{ tag: "live-v1", new_sqlite_classes: ["LiveGuildHub"] }],
        }
      : {}),
    vars: {
      APP_URL: origin,
      DATABASE_URL: databaseUrl,
      ...(sessionSecret ? { SESSION_SECRET: sessionSecret } : {}),
      FEATURED_IMAGE_HOSTS: "",
      DISCORD_CLIENT_ID: "ci-fixture-client",
      DISCORD_CLIENT_SECRET: "ci-fixture-secret",
      DISCORD_BOT_TOKEN: "ci-fixture-token",
      DISCORD_GUILD_ID: "326474832151838730",
      DISCORD_MODERATOR_ROLE_IDS: "",
      DISCORD_INVITE_URL: "https://example.invalid/invite",
      AGENT_EVENTS_ENABLED: "false",
      ...vars,
    },
  };
  await writeFile(config, JSON.stringify(configBody));
  if (args.length && process.platform === "linux") {
    const meminfo = await readFile("/proc/meminfo", "utf8").catch((error) => {
      console.warn(`Could not sample runner memory (${error.code})`);
      return "";
    });
    const availableKiB = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(meminfo)?.[1] ?? "unknown";
    const activeWorkers = workers.filter(({ stopped }) => !stopped).length;
    console.log(
      `Before ${name}: active Wrangler Workers=${activeWorkers}, MemAvailableKiB=${availableKiB}`,
    );
  }
  startup.signal.throwIfAborted();
  if (args.length) console.log(`Launching loopback ${name} Worker`);
  return spawn(
    wrangler,
    [
      "dev",
      "--config",
      config,
      "--local",
      "--ip",
      "127.0.0.1",
      "--port",
      String(port),
      "--inspector-port",
      "0",
      "--persist-to",
      join(scratch, `${name}-state`),
      "--log-level",
      "error",
    ],
    {
      cwd: repo,
      env: {
        ...process.env,
        WRANGLER_SEND_METRICS: "false",
        CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false",
        CLOUDFLARE_INCLUDE_PROCESS_ENV: "false",
      },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    },
  );
}

async function runAdminRsvpControls() {
  const rsvpKitEntry = join(scratch, "kit-admin-rsvp.mjs");
  const rsvpHonoEntry = join(scratch, "hono-admin-rsvp.mjs");
  const secret = FIXTURE_SECRETS.SESSION_SECRET;
  await prepareAdminRsvpFixture(worker, rsvpKitEntry);
  await prepareAdminRsvpFixture(join(repo, "src/worker.ts"), rsvpHonoEntry);
  const [rsvpKit, rsvpHono] = await Promise.all([
    startWorker("kit-rsvp-controls", rsvpKitEntry, assets, secret),
    startWorker("hono-rsvp-controls", rsvpHonoEntry, join(repo, "public"), secret),
  ]);
  await Promise.all(
    [rsvpKit, rsvpHono].map((instance) =>
      listen(instance.child, instance.origin, () => instance.log),
    ),
  );
  await assertKitAdminRsvpControls({
    on: { name: "kit admin on", origin: rsvpKit.origin },
    off: { name: "kit admin off", origin: rsvpKit.origin },
    hono: rsvpHono,
    databaseUrl,
  });
}

async function runInstalledLive() {
  const entry = join(scratch, "kit-live.mjs");
  await writeFile(
    entry,
    `import { withEnv } from "cloudflare:workers";
import worker, { LiveGuildHub as InstalledHub } from ${JSON.stringify(worker)};
import { fixtureHub, controlledFetch } from ${JSON.stringify(fileURLToPath(new URL("./fixtures/kit-live-source.mjs", import.meta.url)))};
export const LiveGuildHub = fixtureHub(InstalledHub);
export default { fetch: controlledFetch(fetch) };
function fetch(request, env, context) {
  const incoming = new URL(request.url);
  if (env.KIT_PARITY_FIXTURE_EVENT_DETAIL === "true" && incoming.pathname.startsWith("/e/")) {
    // Event document ownership requires loopback. Socket and ingest requests
    // still use the separate HTTPS origin required by the installed live hub.
    const bindings = { ...env, APP_URL: incoming.origin };
    return withEnv(bindings, () => worker.fetch(request, bindings, context));
  }
  const url = new URL(incoming.pathname + incoming.search, env.APP_URL);
  const secure = new Request(url, request);
  secure.headers.set("host", url.host);
  // Map the browser's loopback origin to the synthetic HTTPS origin only.
  if (secure.headers.get("origin") === incoming.origin) secure.headers.set("origin", url.origin);
  return worker.fetch(secure, env, context);
}\n`,
  );
  const { LIVE_FIXTURE_GUILD, verifyPublicFanout } = await import("./fixtures/kit-live-fanout.mjs");
  const secret = FIXTURE_SECRETS.SESSION_SECRET;
  const liveVars = {
    APP_URL: "https://kit-live.invalid",
    BOT_ENDPOINT_URL: "https://bot-live.invalid",
    DISCORD_GUILD_ID: LIVE_FIXTURE_GUILD,
    DISCORD_LIVE_INGEST_ENABLED: "true",
    DISCORD_LIVE_SOCKET_ENABLED: "true",
    DISCORD_LIVE_PUBLIC_VOICE_ROOM_IDS: "10,11",
    DISCORD_LIVE_INGEST_KEY_ID: "fixture-ingest",
    DISCORD_LIVE_INGEST_SECRET: "fixture-ingest-value",
    DISCORD_LIVE_SNAPSHOT_KEY_ID: "fixture-snapshot",
    DISCORD_LIVE_SNAPSHOT_SECRET: "fixture-snapshot-value",
  };
  if (installedBrowser) {
    // Run the documents against separate persisted Workers so the hub starts
    // cold and the disabled fixture has a working session bridge.
    const browserVars = { ...liveVars, KIT_PARITY_FIXTURE_EVENT_DETAIL: "true" };
    await withPublicVoiceBrowserWorkers({
      startOff: () =>
        startWorker(
          "kit-voice-off",
          entry,
          assets,
          secret,
          { ...browserVars, DISCORD_LIVE_SOCKET_ENABLED: undefined },
          true,
        ),
      startEnabled: () => startWorker("kit-voice", entry, assets, secret, browserVars, true),
      waitForWorker: (instance) => listen(instance.child, instance.origin, () => instance.log),
      verify: async (offOrigin, enabledOrigin) => {
        const { verifyKitPublicVoice } = await import("./fixtures/kit-public-voice.mjs");
        await verifyKitPublicVoice(offOrigin, enabledOrigin, databaseUrl, secret);
      },
      stopWorker,
    });
    console.log("PASS public voice browser Workers stopped");
  }
  if (!liveSocketOnly && process.env.KIT_INSTALLED_LIVE_SOCKET_SEPARATE === "true") return;
  const live = await startWorker("kit-live", entry, assets, secret, liveVars, true);
  await listen(live.child, live.origin, () => live.log);
  const { verifyKitLiveSocket } = await import("./kit-live-socket.mjs");
  await verifyKitLiveSocket(live.origin, "https://kit-live.invalid", databaseUrl, secret);
  await verifyPublicFanout(live.origin, "https://kit-live.invalid", databaseUrl, secret);
}

async function runEventReadBenchmark() {
  const { benchmarkKitEventRead } = await import("./fixtures/kit-event-read-benchmark.mjs");
  const revision = spawnSync("git", ["rev-parse", "--verify", "HEAD"], {
    cwd: repo,
    encoding: "utf8",
  });
  const sourceSha = revision.status === 0 ? revision.stdout.trim() : null;
  const eventFile = process.env.GITHUB_EVENT_PATH;
  const event = eventFile ? JSON.parse(await readFile(eventFile, "utf8")) : null;
  const pullRequestHeadSha = event?.pull_request?.head?.sha ?? null;
  const receipt = await benchmarkKitEventRead({
    databaseUrl,
    // The guest session decision still requires the Worker to have a signing key.
    startKit: (name, vars) =>
      startWorker(name, worker, assets, FIXTURE_SECRETS.SESSION_SECRET, vars),
    waitForKit: (kit) => listen(kit.child, kit.origin, () => kit.log),
    stopKit: stopWorker,
  });
  const evidence = JSON.stringify({ sourceSha, pullRequestHeadSha, ...receipt }, null, 2);
  const directory = join(repo, "artifacts");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "kit-event-read-benchmark.json"), `${evidence}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(
      process.env.GITHUB_STEP_SUMMARY,
      `## Native Kit event read benchmark\n\n\`\`\`json\n${evidence}\n\`\`\`\n`,
    );
  }
  console.log(`PASS native Kit event read benchmark\n${evidence}`);
  for (const phase of ["cold", "warm"]) {
    if (receipt[phase].estimatedDbRoundTrips === null) {
      console.warn(`Native Kit event read benchmark: ${phase} DB round-trip estimate inconclusive`);
    }
  }
}

async function runWorkerParity() {
  const catalog = await startWorker("kit-offer-recovery", worker, assets, undefined, {
    DEALS_HUB_ENABLED: "true",
    IGDB_GAMES_ENABLED: "true",
  });
  try {
    await listen(catalog.child, catalog.origin, () => catalog.log);
    await assertOfferRecovery({ origin: catalog.origin, databaseUrl });
  } finally {
    await stopCompletedWorkers(workers, []);
  }

  if (installedBrowser) {
    // Run the cutover proof before the broader parity suite starts its Workers.
    const secret = FIXTURE_SECRETS.SESSION_SECRET;
    const { EMBER_CUTOVER_VARS } = await import("./kit-cutover-evidence.mjs");
    const {
      EMBER_FIXTURE_GUILD,
      EMBER_FIXTURE_ORIGIN,
      prepareEmberCutoverFixture,
      verifyEmberCutoverJourney,
    } = await import("./fixtures/kit-ember-cutover-browser.mjs");
    const entry = join(scratch, "kit-ember-cutover.mjs");
    const honoUndoEntry = join(scratch, "hono-ember-undo.mjs");
    await prepareEmberCutoverFixture(entry, worker);
    await prepareEmberCutoverFixture(honoUndoEntry, join(repo, "src/worker.ts"));
    async function startEmberProfile(name, main, assetsDirectory, vars) {
      const instance = await startWorker(name, main, assetsDirectory, secret, {
        ...vars,
        APP_URL: EMBER_FIXTURE_ORIGIN,
        DISCORD_GUILD_ID: EMBER_FIXTURE_GUILD,
      });
      await listen(instance.child, instance.origin, () => instance.log);
      return instance;
    }
    const ember = await startEmberProfile("kit-ember", entry, assets, EMBER_CUTOVER_VARS);
    const fallback = await startEmberProfile("kit-ember-fallback", entry, assets, {
      ...EMBER_CUTOVER_VARS,
      KIT_ROUTE_EMBER_PAGES: "false",
    });
    const honoUndo = await startEmberProfile(
      "hono-ember-undo",
      honoUndoEntry,
      join(repo, "public"),
      {},
    );
    await verifyEmberCutoverJourney({
      kitOrigin: ember.origin,
      kitAssets: assets,
      fallbackOrigin: fallback.origin,
      honoUndoOrigin: honoUndo.origin,
      databaseUrl,
      secret,
    });
    const profiles = [ember, fallback, honoUndo];
    await Promise.all(profiles.map(stopWorker));
    assert.ok(
      profiles.every(({ stopped }) => stopped),
      "cutover profile Workers did not stop",
    );
    console.log("PASS Ember cutover Workers stopped");
  }

  const textProbe = "/__fixture/static-text-parity";
  const textEntry = join(scratch, "kit-static-text.mjs");
  const textFixture = fileURLToPath(
    new URL("./fixtures/kit-static-text-parity.mjs", import.meta.url),
  );
  await writeFile(
    textEntry,
    `import { withEnv } from "cloudflare:workers";
import inner from ${JSON.stringify(worker)};
import { assertStaticTextParity } from ${JSON.stringify(textFixture)};
export default {
  async fetch(request, env, ctx) {
    if (new URL(request.url).pathname !== ${JSON.stringify(textProbe)})
      return inner.fetch(request, env, ctx);
    await assertStaticTextParity((input, overrides) => {
      const bindings = { ...env, ...overrides };
      return withEnv(bindings, () => inner.fetch(input, bindings, ctx));
    });
    return new Response(null, { status: 204 });
  },
};\n`,
  );
  const textWorker = await startWorker("kit-static-text", textEntry, assets, undefined, {
    DATABASE_URL: undefined,
  });
  await listen(textWorker.child, textWorker.origin, () => textWorker.log);
  const textResult = await fetch(`${textWorker.origin}${textProbe}`, {
    signal: AbortSignal.timeout(20_000),
  });
  assert.equal(textResult.status, 204, "static text and vanity parity probes");
  console.log("PASS Kit static text and vanity redirects with exact route and method boundaries");

  const kit = await startWorker("kit", worker, assets, undefined, undefined, args.length > 0);
  const hono = await startWorker("hono", join(repo, "src/worker.ts"), join(repo, "public"));
  const origin = kit.origin;
  await Promise.all([
    listen(kit.child, kit.origin, () => kit.log),
    listen(hono.child, hono.origin, () => hono.log),
  ]);

  if (args.length) {
    const { assertMemberBoardRollback } = await import("./fixtures/kit-member-board-rollback.mjs");
    const secret = FIXTURE_SECRETS.SESSION_SECRET;
    await assertMemberBoardRollback({
      databaseUrl,
      scratch,
      secret,
      worker,
      startKit: async (entry, vars) => {
        const instance = await startWorker(
          "kit-member-board-rollback",
          entry,
          assets,
          secret,
          vars,
        );
        await listen(instance.child, instance.origin, () => instance.log);
        return instance;
      },
    });
  }

  if (args.length) {
    const { assertHotzoneSignalParity } = await import("./fixtures/kit-hotzone-signal-parity.mjs");
    const on = await startWorker("kit-hotzone-signal", worker, assets, undefined, {
      KIT_ROUTE_HOTZONE_SIGNAL: "true",
    });
    await listen(on.child, on.origin, () => on.log);
    await assertHotzoneSignalParity({ hono, off: kit, on, databaseUrl });
    on.child.kill("SIGTERM");
  }

  const opsEntry = join(scratch, "kit-ops.mjs");
  const opsFixture = fileURLToPath(new URL("./fixtures/kit-ops-worker.mjs", import.meta.url));
  const opsProbePath = "/__fixture/ops-parity";
  await writeFile(
    opsEntry,
    `import inner from ${JSON.stringify(worker)};
import { opsFixtureWorker } from ${JSON.stringify(opsFixture)};
export default opsFixtureWorker(inner, ${JSON.stringify(opsProbePath)});\n`,
  );
  const ops = await startWorker("kit-ops", opsEntry, assets, FIXTURE_SECRETS.SESSION_SECRET, {
    DATABASE_URL: undefined,
  });
  await listen(ops.child, ops.origin, () => ops.log);
  const opsParity = await fetch(`${ops.origin}${opsProbePath}`, {
    signal: AbortSignal.timeout(20_000),
  });
  assert.equal(opsParity.status, 200, "ops parity probes passed");
  assert.deepEqual(await opsParity.json(), {
    violations: 2,
    malformed: 2,
    oversized: 4,
    failed: 0,
    alerts: 1,
    outbound: 0,
    queued: 2,
    voice: { throttleReads: 10, sessionReads: 8, outbound: 4 },
  });
  console.log(
    "PASS Kit /up readiness (200 and 503), /version identity and Hono rollback parity, CSP bounds and sampling, alert admission and staging voice probes",
  );

  if (args.length) {
    const agentProbePath = "/__fixture/agent-events-parity";
    const agentFixture = fileURLToPath(
      new URL("./fixtures/kit-agent-events-worker.mjs", import.meta.url),
    );
    const agentEntry = join(scratch, "kit-agent-events.mjs");
    await writeFile(
      agentEntry,
      `import inner from ${JSON.stringify(worker)};
import { agentEventsFixtureWorker } from ${JSON.stringify(agentFixture)};
export default agentEventsFixtureWorker(inner, ${JSON.stringify(agentProbePath)});\n`,
    );
    const agent = await startWorker("kit-agent-events", agentEntry, assets, undefined, {
      DATABASE_URL: undefined,
    });
    await listen(agent.child, agent.origin, () => agent.log);
    const agentParity = await fetch(`${agent.origin}${agentProbePath}`, {
      signal: AbortSignal.timeout(20_000),
    });
    assert.equal(agentParity.status, 200, "agent events parity probes passed");
    assert.deepEqual(await agentParity.json(), {
      draftOwners: ["hono", "kit"],
      replayedBothWays: true,
      dispatches: 0,
    });
    console.log("PASS installed agent events Hono and Kit admission, replay and zero dispatch");

    const disabled = await fetch(`${origin}/internal/discord-live/v1/ingest`, {
      method: "POST",
      redirect: "manual",
    });
    assert.equal(disabled.status, 503, "the installed live route defaults off");
    assert.equal(disabled.headers.get("cache-control"), "no-store");
    assert.equal(await disabled.text(), "");
    const disabledSocket = await fetch(`${origin}/api/discord-live/v1`);
    assert.equal(disabledSocket.status, 503, "the installed socket route defaults off");
    await disabledSocket.body?.cancel();

    await runInstalledLive();
  }
  // Only the base Kit and Hono Workers serve the remaining document probes.
  await stopCompletedWorkers(workers, [kit, hono]);

  const archive = await fetch(`${origin}/events/past`);
  const archiveHtml = await archive.text();
  assert.equal(
    archive.status,
    200,
    `generated Worker serves the archive route (got ${archive.status}; body: ${archiveHtml.slice(0, 500)})`,
  );
  assert.match(archive.headers.get("content-type") ?? "", /text\/html/);
  assert.match(
    archiveHtml,
    /data-testid="past-events"/,
    "archive page is rendered by the generated Kit Worker",
  );
  assert.match(
    archiveHtml,
    /data-testid="past-events-empty"/,
    "archive load reads the empty disposable event database",
  );
  console.log("PASS generated Worker archive request");

  if (args.length) {
    const { assertArchiveRollback } = await import("./fixtures/kit-archive-rollback.mjs");
    await assertArchiveRollback({
      worker,
      scratch,
      databaseUrl,
      start: async (entry) => {
        const instance = await startWorker(
          "kit-archive-rollback",
          entry,
          assets,
          FIXTURE_SECRETS.SESSION_SECRET,
        );
        await listen(instance.child, instance.origin, () => instance.log);
        return instance.origin;
      },
    });
    const { assertKitSourceEvidence } = await import("./fixtures/kit-source-evidence.mjs");
    const firstEvidenceWorker = workers.length;
    try {
      await assertKitSourceEvidence({
        worker,
        honoWorker: join(repo, "src/worker.ts"),
        scratch,
        databaseUrl,
        start: async (name, entry, vars) => {
          const instance = await startWorker(
            `source-evidence-${name}`,
            entry,
            name === "hono" ? join(repo, "public") : assets,
            FIXTURE_SECRETS.SESSION_SECRET,
            vars,
          );
          await listen(instance.child, instance.origin, () => instance.log);
          return instance;
        },
      });
    } finally {
      const evidenceWorkers = workers.slice(firstEvidenceWorker);
      await Promise.all(evidenceWorkers.map(stopWorker));
      assert.ok(
        evidenceWorkers.every(({ stopped }) => stopped),
        "source-evidence Workers did not stop",
      );
    }
    console.log("PASS source-evidence loopback Workers stopped");
  }

  const manifest = await readFile(join(repo, "src/route-ownership.ts"), "utf8");
  const homeMarker = expectedMarkerFor(manifest, "/");
  const home = await fetch(`${origin}/`);
  const homeHtml = await home.text();
  assert.equal(home.status, 200, "guest home GET renders");
  assert.equal(home.headers.get("x-two-renderer"), homeMarker, "home GET follows the manifest");
  assert.equal(home.headers.get("cache-control"), "private, no-store");
  if (homeMarker === "kit") assert.equal(kitHomeHeadingText(homeHtml), "The lobby is open.");
  else assert.match(homeHtml, /<h1 id="home-heading">The lobby is open\.<\/h1>/);
  // No session-secret binding: a guest still gets the safe invite fallback.
  assert.match(homeHtml, /href="\/discord"[^>]*data-testid="discord-join"/);
  assert.doesNotMatch(homeHtml, /data-testid="join"/);
  assert.doesNotMatch(homeHtml, /data-testid="(?:home-standing|home-event-own-rsvp)"/);
  const headHome = await fetch(`${origin}/`, { method: "HEAD" });
  assert.equal(headHome.status, home.status);
  assert.equal(headHome.headers.get("x-two-renderer"), homeMarker, "home HEAD follows GET");
  assert.equal(headHome.headers.get("cache-control"), "private, no-store");
  assert.equal(await headHome.text(), "", "HEAD has no response body");
  console.log("PASS generated Worker guest home GET and HEAD");

  // Content leaves keep #808's zero-stylesheet contract on the served
  // worker. The unit parity harness renders pages without +layout.svelte,
  // so it passes while the served page carries the layout asset link —
  // this is the built-worker pin: the content leaves answer from Kit
  // with the exact inlined leaf block (its sha256 equals the
  // CSP-allowlisted hash), zero stylesheet links, and the Hono body class
  // so the leaf block owns the canvas.
  const leafModule = await readFile(join(repo, "src", "leaf-critical-css.ts"), "utf8");
  const leafHash = leafModule.match(/LEAF_CRITICAL_CSS_SHA256: string = "([^"]+)"/)?.[1];
  assert.ok(leafHash, "leaf CSS hash is generated");
  async function assertContentLeaf(page, leaf) {
    const html = await page.text();
    assert.equal(page.status, 200, `generated Worker serves ${leaf} (got ${page.status})`);
    assert.equal(page.headers.get("x-two-renderer"), "kit", `${leaf} is Kit-owned`);
    assert.equal(
      page.headers.get("cache-control"),
      "public, max-age=3600",
      `${leaf} keeps the Hono cache contract`,
    );
    // includes, not a RegExp: the base64 hash carries +/=, which read as
    // quantifiers and never match literally.
    assert.ok(
      (page.headers.get("content-security-policy") ?? "").includes(`'sha256-${leafHash}'`),
      `${leaf} CSP allowlists the leaf style hash`,
    );
    assert.doesNotMatch(html, /rel="stylesheet"/, `${leaf} ships zero stylesheet links`);
    assert.match(
      html,
      /<body[^>]*class="[^"]*base-theme content-theme/,
      `${leaf} paints the Hono body class`,
    );
    const styleBlocks = [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)];
    assert.equal(styleBlocks.length, 1, `${leaf} inlines exactly one style block`);
    const servedHash = createHash("sha256").update(styleBlocks[0][1], "utf8").digest("base64");
    assert.equal(servedHash, leafHash, `${leaf} style block matches the CSP hash`);
    return html;
  }
  for (const leaf of ["/about", "/faq"]) {
    await assertContentLeaf(await fetch(`${origin}${leaf}`), leaf);
  }
  console.log("PASS generated Worker content-leaf zero-stylesheet contract");

  // The host check requires the Request URL and Host header to agree with
  // APP_URL. Rewrite both inside the fixture, then call the generated Worker
  // directly so the HTTP connection never leaves loopback.
  const stagingEntry = join(scratch, "kit-static.mjs");
  await writeFile(
    stagingEntry,
    `import worker from ${JSON.stringify(worker)};
export default {
  fetch(request, env, context) {
    const local = new URL(request.url);
    const url = new URL(env.APP_URL);
    url.pathname = local.pathname;
    url.search = local.search;
    const stagedRequest = new Request(url, request);
    stagedRequest.headers.set("host", url.host);
    return worker.fetch(stagedRequest, env, context);
  },
};\n`,
  );
  const staging = await startWorker("kit-static", stagingEntry, assets, undefined, {
    APP_URL: STAGING_ORIGIN,
    DATABASE_URL: undefined,
    KIT_ROUTE_ARCHIVE: "true",
    KIT_ROUTE_STATIC: "true",
  });
  await listen(staging.child, staging.origin, () => staging.log);
  for (const [leaf, marker] of [
    ["/about", 'data-testid="about-facts"'],
    ["/faq", 'data-testid="faq-list"'],
    ["/privacy", 'data-testid="privacy-policy"'],
    ["/rules", 'data-testid="rules-list"'],
  ]) {
    const page = await fetch(`${staging.origin}${leaf}`, { redirect: "manual" });
    if (STAGING_STATIC_DOCUMENT_READY.get(leaf) === false) {
      assert.equal(page.status, 200, `${leaf} still serves a document after rollback`);
      assert.equal(page.headers.get("x-two-renderer"), null, `${leaf} rolls back to Hono`);
      assert.ok((await page.text()).includes(marker), `${leaf} retains its content on Hono`);
      continue;
    }
    const html = await assertContentLeaf(page, leaf);
    assert.ok(html.includes(marker), `${leaf} has server-rendered content`);
    assert.doesNotMatch(html, /<script\b/i, `${leaf} ships no JavaScript`);
    assert.equal(page.headers.get("set-cookie"), null, `${leaf} does not set a session cookie`);
    const csp = page.headers.get("content-security-policy")?.split("; ") ?? [];
    assert.ok(csp.includes("script-src 'self'"), `${leaf} retains strict script CSP`);
    assert.ok(
      csp.includes(`style-src 'self' 'sha256-${leafHash}'`),
      `${leaf} retains strict style CSP`,
    );
  }
  console.log("PASS generated Worker archive-static SSR without database, session, or JavaScript");

  // Exercise the post-hook Kit ETag rewrite in the built Worker, not only the
  // framework-free dispatch. Every security header must survive revalidation.
  const ray = "0123456789abcdef";
  const baseline = await fetch(`${origin}/about`, { headers: { "cf-ray": ray } });
  const etag = baseline.headers.get("etag");
  assert.ok(etag, "Kit leaf has an ETag");
  for (const validator of [etag, `W/${etag}`]) {
    const conditional = await fetch(`${origin}/about`, {
      headers: { "cf-ray": ray, "if-none-match": validator },
    });
    assert.equal(conditional.status, 304, `${validator}: Kit returns 304`);
    assert.equal(await conditional.text(), "", "304 has no body");
    for (const name of [
      "etag",
      "cache-control",
      "content-security-policy",
      "x-content-type-options",
      "x-frame-options",
      "referrer-policy",
      "permissions-policy",
      "cross-origin-opener-policy",
      "cross-origin-resource-policy",
      "x-two-renderer",
    ]) {
      assert.ok(baseline.headers.get(name), `baseline includes ${name}`);
      assert.equal(
        conditional.headers.get(name),
        baseline.headers.get(name),
        `${name} survives 304`,
      );
    }
    assert.ok(conditional.headers.get("x-request-id"), "304 retains its request id");
  }
  const miss = await fetch(`${origin}/about`, { headers: { "if-none-match": '"not-the-tag"' } });
  assert.equal(miss.status, 200, "nonmatching validator keeps the representation");
  for (const validator of [null, '"not-the-tag"']) {
    const init = validator ? { headers: { "if-none-match": validator } } : {};
    const [direct, fallback] = await Promise.all([
      fetch(`${hono.origin}/llms.txt`, init),
      fetch(`${origin}/llms.txt`, init),
    ]);
    assert.equal(fallback.status, direct.status, "Hono fallback status is unchanged");
    assert.equal(
      (await fallback.text()).replaceAll(origin, "ORIGIN"),
      (await direct.text()).replaceAll(hono.origin, "ORIGIN"),
      "Hono fallback body is unchanged apart from its configured origin",
    );
    assert.equal(
      fallback.headers.get("content-security-policy"),
      direct.headers.get("content-security-policy"),
    );
  }
  console.log("PASS generated Worker conditional header preservation");

  const api = await fetch(`${origin}/api/agent-events`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(api.status, 404, "disabled fixture ingress fails closed at the Hono API route");
  assert.equal((await api.json()).reason, "ingress_disabled");
  console.log("PASS generated Worker Hono API dispatch");

  // Kit's built-in form CSRF check is disabled, so a cross-origin form POST
  // must reach the hardened gate: the Hono cross_origin 403 with security
  // headers, never Kit's bare "Cross-site POST form submissions" text.
  const form = await fetch(`${origin}/events/past`, {
    method: "POST",
    headers: {
      origin: "https://evil.example",
      "content-type": "application/x-www-form-urlencoded",
    },
    body: "title=x",
  });
  assert.equal(form.status, 403, "cross-origin form POST is refused");
  assert.match(form.headers.get("content-type") ?? "", /application\/json/);
  const formBody = await form.json();
  assert.equal(formBody.error, "cross_origin");
  assert.equal(typeof formBody.request_id, "string");
  assert.ok(formBody.request_id.length > 0, "cross-origin refusal carries request_id");
  assert.deepEqual(Object.keys(formBody).sort(), ["error", "request_id"]);
  assert.equal(form.headers.get("cache-control"), "no-store, private");
  assert.match(
    form.headers.get("content-security-policy") ?? "",
    /default-src 'self'/,
    "form refusal leaves hardened",
  );
  console.log("PASS generated Worker cross-origin form POST refusal");

  const asset = await fetch(`${origin}/favicon.ico`);
  assert.equal(asset.status, 200, "public assets are served from the Kit asset directory");
  assert.match(
    asset.headers.get("content-type") ?? "",
    /image\/x-icon|image\/vnd\.microsoft\.icon/,
  );
  assert.ok((await asset.arrayBuffer()).byteLength > 0, "favicon response has a body");
  console.log("PASS Kit edge public asset response");

  // Ordinary CI exercises the stock build here. The installed-output mode
  // also runs in cutover qualification and has its own fixture contract.
  if (args.length === 0) {
    const { assertPublicAssetParity } = await import("./fixtures/kit-public-asset-parity.mjs");
    await assertPublicAssetParity({ honoOrigin: hono.origin, kitOrigin: origin });
    console.log("PASS public stylesheet, pinned font and missing font response parity");
  }

  // These files are generated by Kit and have no Hono representation. Compare
  // only the security headers against Hono's response at the same URL, not
  // their status or body. The existing kit-header-parity test pins the /*
  // block to securityHeadersFor; the runtime check exercises the edge boundary.
  const headerSource = await readFile(join(web, "_headers"), "utf8");
  const assetBlock = headerSource.split(/^\/\*\s*$/m)[1]?.split(/^\S/m)[0];
  assert.ok(assetBlock, "source contains the asset security header block");
  const assetHeaders = assetBlock
    .split("\n")
    .filter((line) => /^\s{2}[^\s#][^:]*:/.test(line))
    .map((line) => line.trim().split(":", 1)[0].toLowerCase());
  assert.ok(assetHeaders.includes("content-security-policy"), "asset policy includes CSP");
  assert.equal(new Set(assetHeaders).size, assetHeaders.length, "asset headers are unique");
  function assertAssetHeaders(direct, built, label) {
    for (const name of assetHeaders) {
      const expected = direct.get(name);
      const actual = built.get(name);
      assert.ok(expected, `${label}: Hono is missing ${name}`);
      assert.ok(actual, `${label}: Kit is missing ${name}`);
      assert.equal(actual, expected, `${label}: ${name}`);
    }
  }
  // Neither one-sided nor joint absence may pass as equal.
  const fullHeaders = new Headers(assetHeaders.map((name) => [name, "present"]));
  const missingHeaders = new Headers(fullHeaders);
  missingHeaders.delete("content-security-policy");
  assert.throws(() => assertAssetHeaders(fullHeaders, missingHeaders, "negative control"));
  assert.throws(() => assertAssetHeaders(missingHeaders, missingHeaders, "negative control"));

  async function firstImmutable(directory, prefix = "/_app/immutable") {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        const nested = await firstImmutable(join(directory, entry.name), path);
        if (nested) return nested;
      } else if (entry.isFile()) return path;
    }
    return null;
  }
  const immutable = await firstImmutable(join(assets, "_app/immutable"));
  assert.ok(immutable, "adapter build contains an immutable asset");
  for (const path of [immutable, "/_app/version.json"]) {
    const get = await fetch(`${origin}${path}`);
    assert.equal(get.status, 200, `${path}: generated asset exists`);
    const etag = get.headers.get("etag");
    assert.ok(etag, `${path}: generated asset has an ETag`);
    for (const [method, validator] of [
      ["GET", null],
      ["HEAD", null],
      ["GET", etag],
      ["HEAD", etag],
      ["GET", '"not-the-asset-tag"'],
      ["POST", null],
      ["OPTIONS", null],
    ]) {
      const init = {
        method,
        redirect: "manual",
        headers: validator ? { "if-none-match": validator } : {},
      };
      const [direct, built] = await Promise.all([
        fetch(`${hono.origin}${path}`, init),
        fetch(`${origin}${path}`, init),
      ]);
      const label = `${method} ${path} ${validator ?? "unconditional"}`;
      // Every response (200, 304, 405) keeps production's cache and robots policy.
      const cache = path === immutable ? "public, immutable, max-age=31536000" : "no-cache";
      assert.equal(built.headers.get("cache-control"), cache, `${label}: cache`);
      const robots = built.headers.get("x-robots-tag");
      assert.equal(robots, "noindex, noindex, nofollow", `${label}: robots`);
      if (["GET", "HEAD"].includes(method)) {
        assert.equal(built.status, validator === etag ? 304 : 200, `${label}: asset status`);
      } else {
        // The edge refuses other methods on an existing file; caches never
        // reuse that 405 for a GET.
        assert.equal(built.status, 405, `${label}: edge refusal`);
        assert.equal((await built.arrayBuffer()).byteLength, 0, `${label}: empty refusal`);
      }
      assertAssetHeaders(direct.headers, built.headers, label);
      await Promise.all([direct.arrayBuffer(), built.bodyUsed ? null : built.arrayBuffer()]);
    }
  }
  console.log("PASS generated Worker adapter asset security headers");

  // A missing chunk is not a file, so it must still reach the Worker, whose
  // adapter branch replaces the immutable _headers policy with no-store. A
  // cached 404 would outlive the deploy that adds the chunk.
  const missingChunk = immutable.replace(/[^/]+$/, "missing-chunk.CEILEDGE.js");
  const missing = await fetch(`${origin}${missingChunk}`, { redirect: "manual" });
  await missing.arrayBuffer();
  assert.equal(missing.status, 404, `${missingChunk}: status`);
  assert.match(missing.headers.get("cache-control") ?? "", /^no-store\b/, `${missingChunk}: cache`);
  console.log("PASS missing immutable chunk reaches the Worker uncached");

  // Slash parity: Hono treats /x and /x/ as distinct paths and never
  // redirects between them. The Kit Worker must answer every variant exactly as
  // the direct Hono Worker does on the same fixture database: same status, no
  // redirect, same security headers, same body, with method, body and query
  // forwarded through the catch-all. Origins, request ids and nonces are
  // normalized because they are per-instance or per-request.
  const SECURITY_HEADERS = [
    "content-type",
    "cache-control",
    "location",
    "allow",
    "content-security-policy",
    "x-content-type-options",
    "x-frame-options",
    "referrer-policy",
    "permissions-policy",
    "cross-origin-opener-policy",
    "cross-origin-resource-policy",
    "x-two-origin",
    "x-two-renderer",
  ];
  const normalize = (value, worker, requestId) => {
    let out = value.split(worker.origin).join("ORIGIN");
    if (requestId) out = out.split(requestId).join("REQUEST_ID");
    return out
      .replace(/nonce-[A-Za-z0-9+/=_-]+/g, "nonce-NONCE")
      .replace(/nonce="[^"]*"/g, 'nonce="NONCE"')
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "UUID");
  };
  const shape = (value) =>
    Array.isArray(value)
      ? value.map(shape)
      : value && typeof value === "object"
        ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shape(v)]))
        : typeof value;
  async function observe(worker, path, init, { jsonShape = false } = {}) {
    const requestHeaders = new Headers(init.headers);
    if (
      init.method &&
      !["GET", "HEAD", "OPTIONS"].includes(init.method) &&
      !requestHeaders.has("origin")
    ) {
      requestHeaders.set("origin", worker.origin);
    }
    const response = await fetch(`${worker.origin}${path}`, {
      redirect: "manual",
      ...init,
      headers: requestHeaders,
    });
    const requestId = response.headers.get("x-request-id");
    const text = await response.text();
    const headers = {};
    for (const name of SECURITY_HEADERS) {
      const value = response.headers.get(name);
      if (value !== null) headers[name] = normalize(value, worker, requestId);
    }
    let body = normalize(text, worker, requestId);
    if (jsonShape) {
      // /up carries timings and revision data; compare its JSON shape only.
      try {
        body = JSON.stringify(shape(JSON.parse(text)));
      } catch {
        // Not JSON (HEAD or a Hono 404 page): the normalized text stands.
      }
    }
    return { status: response.status, headers, body, hasRequestId: requestId !== null };
  }
  async function assertParity(label, path, init = {}, options = {}) {
    const [fromHono, fromKit] = await Promise.all([
      observe(hono, path, init, options),
      observe(kit, path, init, options),
    ]);
    assert.ok(
      fromHono.status < 300 || fromHono.status >= 400,
      `${label}: direct Hono does not redirect (got ${fromHono.status})`,
    );
    assert.ok(
      fromKit.status < 300 || fromKit.status >= 400,
      `${label}: Kit Worker does not redirect (got ${fromKit.status})`,
    );
    assert.equal(fromKit.status, fromHono.status, `${label}: status matches direct Hono`);
    assert.equal(fromKit.hasRequestId, fromHono.hasRequestId, `${label}: request id presence`);
    assert.deepEqual(fromKit.headers, fromHono.headers, `${label}: headers match direct Hono`);
    assert.equal(fromKit.body, fromHono.body, `${label}: body matches direct Hono`);
    return fromHono;
  }

  const secret = FIXTURE_SECRETS.SESSION_SECRET;
  async function startAdminProbe(name, source, directory, vars) {
    if (!args.length) return startWorker(name, source, directory, secret, vars);
    const entry = join(scratch, `${name}-duplicate-probe.mjs`);
    await prepareAdminDuplicateProbe(source, entry);
    return startWorker(name, entry, directory, secret, vars);
  }
  const honoEntry = join(repo, "src/worker.ts");
  const honoWithSession = await startAdminProbe(
    "hono-session",
    args.length
      ? await prepareAdminLifecycleFixture(honoEntry, join(scratch, "hono-lifecycle.mjs"))
      : honoEntry,
    join(repo, "public"),
  );
  const kitWithSession = await startAdminProbe(
    "kit-session",
    args.length
      ? await prepareAdminLifecycleFixture(worker, join(scratch, "kit-off-lifecycle.mjs"))
      : worker,
    assets,
  );
  await Promise.all(
    [honoWithSession, kitWithSession].map((instance) =>
      listen(instance.child, instance.origin, () => instance.log),
    ),
  );
  if (!args.length) {
    await assertKitAttendanceDisabled(kitWithSession, databaseUrl);
    await assertMixedAdminAuthRollback({
      worker,
      scratch,
      databaseUrl,
      start: async (entry, vars) => {
        const instance = await startWorker("kit-mixed-admin-auth", entry, assets, secret, vars);
        await listen(instance.child, instance.origin, () => instance.log);
        return instance.origin;
      },
    });
    const profile = await startWorker("kit-profile-write", worker, assets, secret, {
      KIT_ROUTE_PROFILE_WRITES: "true",
    });
    await listen(profile.child, profile.origin, () => profile.log);
    const { assertKitProfileWriteParity } = await import("./fixtures/kit-profile-write-parity.mjs");
    const { prepareKitSteamFixture, fixtureSteamVars } = await import(
      "./fixtures/kit-steam-profile.mjs"
    );
    const steamEntry = await prepareKitSteamFixture(worker, join(scratch, "kit-steam-profile.mjs"));
    const steam = await startWorker(
      "kit-steam-profile",
      steamEntry,
      assets,
      secret,
      fixtureSteamVars,
    );
    await listen(steam.child, steam.origin, () => steam.log);
    await assertKitProfileWriteParity({
      kit: profile.origin,
      steam: steam.origin,
      off: kitWithSession.origin,
      hono: honoWithSession.origin,
      databaseUrl,
      secret,
    });
  }

  if (args.length) {
    const { assertKitQueueRedispatchServing } = await import("./fixtures/kit-queue-redispatch.mjs");
    await assertKitQueueRedispatchServing({
      worker,
      scratch,
      databaseUrl,
      start: async (entry) => {
        const instance = await startWorker("kit-queue-redispatch", entry, assets, secret);
        await listen(instance.child, instance.origin, () => instance.log);
        return instance.origin;
      },
    });
  }

  if (args.length) {
    const { assertMembersNotFoundParity } = await import(
      "./fixtures/kit-members-not-found-parity.mjs"
    );
    const members404 = await startKit("kit-members-not-found", {
      KIT_ROUTE_MEMBERS_NOT_FOUND: "true",
    });
    await assertMembersNotFoundParity({
      hono: honoWithSession,
      off: kitWithSession,
      on: members404,
      databaseUrl,
      secret,
    });
    const entry = join(scratch, "kit-admin.mjs");
    const vars = await prepareAdminFixture(worker, entry);
    const lifecycleEntry = await prepareAdminLifecycleFixture(
      entry,
      join(scratch, "kit-lifecycle.mjs"),
    );
    const adminStart = startAdminProbe("kit-admin", lifecycleEntry, assets, vars);
    const bookmarksStart = startKit("kit-admin-bookmarks", {
      KIT_ROUTE_ADMIN: "true",
    });
    const [admin, bookmarks] = await Promise.all([adminStart, bookmarksStart]);
    await listen(admin.child, admin.origin, () => admin.log);
    await assertFeaturedUnpublishParity({
      kit: admin,
      off: kitWithSession,
      hono: honoWithSession,
      databaseUrl,
    });
    await assertFeaturedDeleteParity({ kit: admin, off: kitWithSession, databaseUrl });
    await assertAdminEventRosterParity({ kit: admin, fallback: kitWithSession, databaseUrl });
    await assertKitAdminServing({
      kit: admin,
      bookmarks,
      off: kitWithSession,
      hono: honoWithSession,
      databaseUrl,
    });
    const previewWorkers = [];
    try {
      await assertKitQueuePreviewServing({
        worker,
        honoWorker: join(repo, "src/worker.ts"),
        scratch,
        databaseUrl,
        start: async (name, entry) => {
          const instance = await startWorker(
            `queue-preview-${name}`,
            entry,
            name === "hono" ? join(repo, "public") : assets,
            secret,
          );
          previewWorkers.push(instance);
          await listen(instance.child, instance.origin, () => instance.log);
          return instance;
        },
      });
    } finally {
      await Promise.all(previewWorkers.map(stopWorker));
    }
    assert.ok(
      previewWorkers.every(({ stopped }) => stopped),
      "queue preview Workers did not stop",
    );
    console.log("PASS queue preview Workers stopped and synthetic fixture cleanup completed");

    await assertInstalledJoinAttemptDetail({
      worker,
      scratch,
      databaseUrl,
      start: async (main, vars) => {
        const instance = await startWorker(
          "kit-admin-join-attempt-detail",
          main,
          assets,
          secret,
          vars,
        );
        await listen(instance.child, instance.origin, () => instance.log);
        return { name: instance.name, origin: instance.origin };
      },
    });
    await runAdminRsvpControls();

    await assertFeaturedLegacyRedirects({
      on: bookmarks,
      off: kitWithSession,
      hono: honoWithSession,
      databaseUrl,
    });

    async function observeDataRedirect(worker, path) {
      const response = await fetch(`${worker.origin}${path}`, { redirect: "manual" });
      assert.equal(response.status, 302, `${path}: Hono guest redirect`);
      assert.equal(response.headers.get("location"), "/auth/discord", `${path}: login location`);
      const cookies = response.headers.getSetCookie();
      assert.equal(cookies.length, 1, `${path}: one intended-login cookie`);
      assert.ok(
        cookies[0].startsWith(`__Host-two_login_intended=${encodeURIComponent(path)}.`),
        `${path}: cookie carries the original path and query`,
      );
      assert.equal(response.headers.get("x-two-renderer"), null, `${path}: not a Kit render`);
      const requestId = response.headers.get("x-request-id");
      assert.ok(requestId, `${path}: request correlation survives`);
      const headers = [...SECURITY_HEADERS, "vary"].map((name) =>
        normalize(response.headers.get(name) ?? "", worker, requestId),
      );
      return { headers, cookies, body: await response.text() };
    }

    for (const path of ["/admin/__data.json?tab=events", "/members/__data.json"]) {
      const [direct, installed] = await Promise.all([
        observeDataRedirect(honoWithSession, path),
        observeDataRedirect(kitWithSession, path),
      ]);
      assert.deepEqual(installed, direct, `${path}: installed facade preserves Hono response`);
    }
    console.log("PASS installed Worker preserves Hono data redirects");

    const kitData = await fetch(`${kitWithSession.origin}/admin/join-attempts/__data.json`, {
      redirect: "manual",
    });
    assert.equal(kitData.status, 200, "Kit-owned data redirect remains a JSON response");
    assert.deepEqual(await kitData.json(), {
      type: "redirect",
      status: 302,
      location: "/auth/discord?next=%2Fadmin%2Fjoin-attempts",
    });
    console.log("PASS installed Worker preserves Kit-owned data redirects");
  }
  await stopCompletedWorkers(workers, [kit, hono, kitWithSession, honoWithSession]);

  // GET and HEAD, with and without a query, across slash variants. /members/
  // and /up/ are non-page paths; the rest are enabled page variants.
  const pagePaths = [
    "/about/",
    "/faq/",
    "/events/",
    "/events/past/",
    "/events/past/?page=2",
    "/members",
    "/members/",
    "/members/?q=a&q=b",
    "/up",
    "/up/",
    "/up/?x=1",
  ];
  for (const path of pagePaths) {
    const isUp = path.startsWith("/up");
    for (const method of ["GET", "HEAD"]) {
      await assertParity(`${method} ${path}`, path, { method }, { jsonShape: isUp });
    }
  }
  console.log("PASS generated Worker GET/HEAD slash parity with direct Hono");

  for (const path of ["/members", "/members/", "/__browser_fixture__?state=server-contract"]) {
    const result = await assertParity(`retired or fixture-only ${path}`, path);
    assert.equal(result.status, 404, `${path} must remain unavailable`);
    assert.doesNotMatch(result.body, /Listed Server Fixture|Hidden Server Fixture/);
  }

  // The strict (non-redirecting) slash contract must hold for the pages Kit
  // owns: the no-slash form is Kit-owned, the slash form is Hono's answer.
  for (const path of ["/about/", "/faq/", "/events/past/"]) {
    const res = await fetch(`${origin}${path}`, { redirect: "manual" });
    await res.arrayBuffer();
    assert.notEqual(res.headers.get("x-two-renderer"), "kit", `${path} stays with Hono`);
  }
  console.log("PASS generated Worker slash variants stay with Hono");

  // Unsafe methods through slash variants: method must reach Hono, so the
  // method-specific answer (404/405/403) matches the direct Hono Worker.
  const jsonHeaders = { "content-type": "application/json" };
  for (const path of ["/api/x", "/api/x/", "/api/x/?a=1", "/members/", "/up/", "/events/past/"]) {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      await assertParity(`${method} ${path}`, path, {
        method,
        headers: jsonHeaders,
        body: JSON.stringify({ probe: path }),
      });
    }
    await assertParity(`OPTIONS ${path}`, path, { method: "OPTIONS" });
  }
  await assertParity("POST / stays with Hono", "/", {
    method: "POST",
    headers: jsonHeaders,
    body: "{}",
  });
  const postApiX = await assertParity("POST /api/x/", "/api/x/", {
    method: "POST",
    headers: jsonHeaders,
    body: "{}",
  });
  assert.equal(postApiX.status, 404, "POST /api/x/ is an unknown API path answered by Hono");
  assert.match(postApiX.headers["content-type"] ?? "", /text\/html/);
  console.log("PASS generated Worker unsafe-method slash parity with direct Hono");

  // Body forwarding: the disabled ingress answers 404 for a small body and 413
  // once the forwarded body exceeds Hono's 32 KiB budget, on both slash forms.
  // A dropped or truncated body could not produce the 413.
  for (const path of ["/api/agent-events", "/api/agent-events/"]) {
    const small = await assertParity(`POST ${path} small`, path, {
      method: "POST",
      headers: jsonHeaders,
      body: "{}",
    });
    const big = await assertParity(`POST ${path} oversized`, path, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ pad: "x".repeat(40 * 1024) }),
    });
    if (path === "/api/agent-events") {
      assert.equal(small.status, 404, "small body reaches the disabled ingress");
      assert.equal(big.status, 413, "oversized body is forwarded and refused by Hono");
    }
  }
  console.log("PASS generated Worker body forwarding");

  // Security controls through the slash variants: the cross-origin gate and
  // its hardened headers apply identically, and no variant redirects.
  for (const path of ["/events/past/", "/api/x/", "/members/", "/events/past/?page=2"]) {
    const refused = await assertParity(`cross-origin POST ${path}`, path, {
      method: "POST",
      headers: {
        origin: "https://evil.example",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: "title=x",
    });
    assert.equal(refused.status, 403, `${path} cross-origin form POST is refused`);
    assert.match(refused.headers["content-security-policy"] ?? "", /default-src 'self'/);
  }
  console.log("PASS generated Worker slash security parity with direct Hono");

  // Canonical/API boundary: API and reserved prefixes with and without a
  // trailing slash never turn into Kit pages or redirects.
  for (const path of ["/api", "/api/", "/api/events/", "/api/events/past/", "/auth/discord/"]) {
    const res = await assertParity(`GET ${path}`, path);
    assert.ok(res.status < 300 || res.status >= 400, `${path} does not redirect`);
    const viaKit = await fetch(`${origin}${path}`, { redirect: "manual" });
    await viaKit.arrayBuffer();
    assert.notEqual(viaKit.headers.get("x-two-renderer"), "kit", `${path} is never Kit-rendered`);
  }
  console.log("PASS generated Worker canonical/API boundary parity");

  // With loopback's ops flag absent, the reserved version read and its method,
  // slash and data variants still reach the direct Hono owner.
  for (const [method, path, expected] of [
    ["GET", "/version?probe=admission", 200],
    ["HEAD", "/version", 200],
    ["POST", "/version", 404],
    ["GET", "/version/", 404],
    ["GET", "/version/__data.json", 404],
  ]) {
    const label = `API families off: ${method} ${path}`;
    const result = await assertParity(label, path, { method });
    assert.equal(result.status, expected, label);
    assert.equal(result.headers["x-two-renderer"], undefined, `${label}: Hono owns the response`);
  }
  console.log("PASS generated Worker reserved method/path parity with API families off");
  await stopCompletedWorkers(workers, [kitWithSession, honoWithSession]);

  async function startKit(name, vars, entry = worker) {
    const instance = await startWorker(name, entry, assets, secret, vars);
    await listen(instance.child, instance.origin, () => instance.log);
    return instance;
  }

  const [eventWritesOn, eventJsonOn, publicApiOn, feedOn, combinedOn] = await Promise.all([
    startKit("kit-event-writes-on", { KIT_ROUTE_EVENT_WRITES: "true" }),
    startKit("kit-event-json-on", {
      APP_URL: honoWithSession.origin,
      KIT_ROUTE_FEEDS: "false",
      KIT_ROUTE_EVENT_JSON: "true",
      KIT_ROUTE_PUBLIC_API: "false",
    }),
    startKit("kit-public-api-on", {
      APP_URL: honoWithSession.origin,
      KIT_ROUTE_FEEDS: "false",
      KIT_ROUTE_EVENT_JSON: "false",
      KIT_ROUTE_PUBLIC_API: "true",
    }),
    startKit("kit-feed-on", {
      APP_URL: honoWithSession.origin,
      KIT_ROUTE_FEEDS: "true",
      KIT_ROUTE_EVENT_JSON: "false",
      KIT_ROUTE_PUBLIC_API: "false",
      KIT_ROUTE_SEO: "false",
    }),
    startKit("kit-event-json-and-feeds-on", {
      APP_URL: honoWithSession.origin,
      KIT_ROUTE_FEEDS: "true",
      KIT_ROUTE_EVENT_JSON: "true",
    }),
  ]);
  await assertResponseContracts({ hono: honoWithSession, off: kitWithSession, on: eventWritesOn });
  await assertEventCreateFormParity({
    hono: honoWithSession,
    off: kitWithSession,
    on: eventWritesOn,
    databaseUrl,
  });
  await assertEventReadsParity({
    hono: honoWithSession,
    unset: kitWithSession,
    feedOn,
    combinedOn,
    eventJsonOn,
    publicApiOn,
    databaseUrl,
  });
  await stopCompletedWorkers(workers, [kitWithSession, honoWithSession, feedOn]);

  await assertStaticFeedParity({
    hono: honoWithSession,
    kit: kitWithSession,
    feedOn,
    databaseUrl,
    assertSubscriptionRollback: args.length
      ? async (event) => {
          const { assertCalendarSubscriptionRollback } = await import(
            "./fixtures/kit-calendar-subscription-rollback.mjs"
          );
          await assertCalendarSubscriptionRollback({
            event,
            scratch,
            worker,
            startKit,
          });
        }
      : undefined,
    startKit,
    startSecurityTxtPair: async () => {
      const appUrl = "https://policy.example.test";
      const [direct, enabled] = await Promise.all(
        [
          ["hono-policy", join(repo, "src/worker.ts"), join(repo, "public"), undefined],
          ["kit-policy", worker, assets, "true"],
        ].map(async ([name, main, assetsDirectory, flag]) => {
          // Present synthetic HTTPS authorities without leaving loopback.
          const entry = join(scratch, `${name}.mjs`);
          await writeFile(
            entry,
            `import worker from ${JSON.stringify(main)};
export default {
  fetch(request, env, context) {
    const original = new URL(request.url);
    const url = new URL(env.APP_URL);
    const canonicalHost = url.host;
    url.host = request.headers.get("x-fixture-url-host") ?? canonicalHost;
    url.pathname = original.pathname;
    url.search = original.search;
    const rewritten = new Request(url, request);
    rewritten.headers.set("host", request.headers.get("x-fixture-host") ?? canonicalHost);
    rewritten.headers.delete("x-fixture-url-host");
    rewritten.headers.delete("x-fixture-host");
    return worker.fetch(rewritten, env, context);
  },
};\n`,
          );
          const instance = await startWorker(name, entry, assetsDirectory, undefined, {
            APP_URL: appUrl,
            DATABASE_URL: undefined,
            KIT_ROUTE_SECURITY_TXT: flag,
          });
          await listen(instance.child, instance.origin, () => instance.log);
          return instance;
        }),
      );
      return { appUrl, direct, enabled };
    },
  });
  await stopCompletedWorkers(workers, [kitWithSession]);

  const authEntry = join(scratch, "kit-auth.mjs");
  const authFixture = fileURLToPath(new URL("./fixtures/kit-auth-worker.mjs", import.meta.url));
  await writeFile(
    authEntry,
    `import inner from ${JSON.stringify(worker)};
import { authFixtureWorker } from ${JSON.stringify(authFixture)};
export default authFixtureWorker(inner);\n`,
  );
  const authSecret = FIXTURE_SECRETS.SESSION_SECRET;
  const auth = await startWorker("kit-auth", authEntry, assets, authSecret, {
    DATABASE_URL: undefined,
  });
  await listen(auth.child, auth.origin, () => auth.log);
  const { assertAuthParity } = await import("./fixtures/kit-auth-parity.mjs");
  await assertAuthParity(auth.origin, authSecret, !args.length || installedBrowser);

  if (args.length) {
    const probePath = "/__fixture/machine-parity";
    const fixture = fileURLToPath(new URL("./fixtures/kit-machine-parity.mjs", import.meta.url));
    for (const { name, main, assetsDirectory } of [
      {
        name: "hono-machine",
        main: join(repo, "src/worker.ts"),
        assetsDirectory: join(repo, "public"),
      },
      { name: "kit-machine", main: worker, assetsDirectory: assets },
    ]) {
      const entry = join(scratch, `${name}.mjs`);
      await writeFile(
        entry,
        `import inner from ${JSON.stringify(main)};
import { machineParityWorker } from ${JSON.stringify(fixture)};
export default machineParityWorker(inner, ${JSON.stringify(probePath)}, ${name === "kit-machine"});\n`,
      );
      const instance = await startWorker(name, entry, assetsDirectory, undefined, {
        DATABASE_URL: undefined,
      });
      await listen(instance.child, instance.origin, () => instance.log);
      const response = await fetch(`${instance.origin}${probePath}`, {
        signal: AbortSignal.timeout(20_000),
      });
      assert.equal(response.status, 200, `${name}: machine parity probes passed`);
      assert.deepEqual(await response.json(), {
        agentCreate: 201,
        mcpAdmission: "verified",
        mcpUploadBounds: "verified",
        mcpComplete: "eof",
        mcpReaderCancel: "cancelled",
        eventMarkdownErrors: { GET: [500, 503], HEAD: [500, 503] },
      });
      console.log(
        `PASS ${name} agent JSON, MCP ownership, upload bounds, admission and SSE, and event Markdown GET and HEAD error envelopes`,
      );
    }
    const { verifyKitMachineDisconnect } = await import("./fixtures/kit-machine-disconnect.mjs");
    await verifyKitMachineDisconnect(worker, scratch);

    // The parity reads include branded 404s. Use a fresh Hono isolate so its
    // suggestions come from the same fixture as the two fresh Kit isolates.
    const markdownHono = await startWorker(
      "hono-event-markdown",
      join(repo, "src/worker.ts"),
      join(repo, "public"),
      secret,
    );
    await listen(markdownHono.child, markdownHono.origin, () => markdownHono.log);
    const { assertEventMarkdownParity } = await import("./fixtures/kit-event-markdown-parity.mjs");
    const { assertEventDetailRollback } = await import("./fixtures/kit-event-detail-rollback.mjs");
    await assertEventMarkdownParity({
      hono: markdownHono,
      kit: kitWithSession,
      databaseUrl,
      assertEventDetail: (event) =>
        assertEventDetailRollback({
          event,
          scratch,
          kit: { main: worker, assets },
          hono: { main: join(repo, "src/worker.ts"), assets: join(repo, "public") },
          startWorker: (name, main, assetsDirectory, vars, reportPhase) =>
            startWorker(name, main, assetsDirectory, undefined, vars, false, {
              reportPhase,
              deferHttpReadiness: true,
            }),
          waitForWorker: (instance) => listen(instance.child, instance.origin, () => ""),
        }),
      startKit: async (name, vars) => {
        const instance = await startWorker(name, worker, assets, secret, vars);
        await listen(instance.child, instance.origin, () => instance.log);
        return instance;
      },
    });
  }
}

// Buffer Worker output and print it only on failure so all proof modes show
// the error and close every Worker they started.
const runProof = eventBenchmarkOnly
  ? runEventReadBenchmark
  : liveSocketOnly
    ? runInstalledLive
    : installedAdminRsvp
      ? runAdminRsvpControls
      : runWorkerParity;
await withWorkerCleanup(runProof, async (failed) => {
  // A parallel startup may still be preparing or retrying after its sibling fails.
  startup.abort();
  await Promise.allSettled(starting);
  await cleanUpWorkers(workers, scratch, failed);
  if (args.length) console.log("PASS loopback Workers and scratch cleaned up");
});
