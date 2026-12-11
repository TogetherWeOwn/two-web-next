import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import {
  advanceFixture,
  createFixture,
  fixtureDatabase,
  fixtureNames,
  removeFixture,
  seedCatalogFixture,
  stagingConfig,
} from "./kit-cutover-database.mjs";
import { smoke } from "../bin/smoke.mjs";
import { REQUIRED_PRODUCTION_SECRETS } from "./check-production-secrets.mjs";
import { assertStagedAdminServing } from "./fixtures/kit-admin-serving.mjs";
import { stagedAuthJourney } from "./fixtures/kit-auth-cutover.mjs";
import { proveEventsEdge } from "./fixtures/kit-events-edge-proof.mjs";
import {
  ADMIN_STAGING_CHECKS,
  AUTH_STAGING_CHECKS,
  CATALOG_BROWSE_FLAGS,
  CATALOG_CUTOVER_VARS,
  GAME_REVIEWS_BINDING,
  CATALOG_LEDGER_STATE,
  EMBER_CUTOVER_VARS,
  LEDGER_STATES,
  STAGING_WORKER,
  WranglerOperationError,
  ledgerPrefixes,
  readReady,
  sourceInputs,
  uploadVersion,
  verifyPackage,
  verifyStagingProof,
  verifyReviewServing,
  wrangler,
} from "./kit-cutover-evidence.mjs";
import { KIT_ROUTE_FLAGS } from "./production-deploy-gate.mjs";
import { liveVersion, rollbackAction } from "./rollback-target.mjs";
import { sha256 } from "./worker-bundle-evidence.mjs";

const cutoverProfile = process.env.CUTOVER_PROFILE || "all-off";
const MAX_WORKERS_RESPONSE_BYTES = 1024 * 1024;

const baselineFor = (profile) =>
  profile === "catalog"
    ? "auth"
    : profile === "auth"
      ? "admin"
      : profile === "admin"
        ? "ember"
        : "hono";
const configFor = (profile) =>
  profile === "kit" || profile === "hono" ? "wrangler.json" : `wrangler.${profile}.json`;

function cancelBody(stream) {
  // Disposal can fail after an abort. Keep the status or reader error authoritative.
  void stream?.cancel().catch(() => undefined);
}

async function readWorkersResponse(response, { settings, strictUtf8 }) {
  if (!response.ok) {
    cancelBody(response.body);
    if (response.status === 404) return null;
    throw new Error("staging Workers API refused the request");
  }

  assert.ok(response.body, "staging Workers API response body missing");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: strictUtf8 });
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_WORKERS_RESPONSE_BYTES) break;
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    throw new Error("staging Workers API response could not be read");
  } finally {
    cancelBody(reader);
    reader.releaseLock();
  }
  assert.ok(bytes <= MAX_WORKERS_RESPONSE_BYTES, "staging Workers API response too large");

  let body;
  try {
    body = JSON.parse(text + decoder.decode());
  } catch {
    throw new Error("staging Workers API response was not valid JSON");
  }
  assert.ok(body?.success === true, "staging Workers API returned an error");
  // Only HTTP 404 proves that the script is absent.
  if (settings) {
    assert.ok(
      body.result && typeof body.result === "object" && !Array.isArray(body.result),
      "staging Workers API returned invalid settings",
    );
  }
  return body.result;
}

export function cloudflare({
  account = process.env.CLOUDFLARE_ACCOUNT_ID,
  token = process.env.CLOUDFLARE_API_TOKEN,
  fetchImpl = fetch,
} = {}) {
  assert.ok(
    /^[a-f0-9]{32}$/.test(account ?? "") && token,
    "missing staging Cloudflare credentials",
  );
  return async (path, method = "GET") => {
    const settings = method === "GET" && /^scripts\/[^/]+\/settings$/.test(path);
    const readback = settings || method === "DELETE";
    const response = await fetchImpl(
      `https://api.cloudflare.com/client/v4/accounts/${account}/workers/${path}`,
      {
        method,
        headers: { Authorization: `Bearer ${token}` },
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      },
    ).catch((error) => {
      if (readback) throw new Error("staging Workers API request failed");
      throw error;
    });
    return readWorkersResponse(response, { settings, strictUtf8: readback });
  };
}

export async function verifyServed(
  origin,
  prefixes,
  identity,
  version,
  state,
  renderer,
  { probeReady = readReady, probeRoutes = smoke, wait = delay } = {},
) {
  const attempts = 6;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    // Readiness and public routes are separate requests. During Worker
    // propagation, one can reach the target while another reaches the prior version.
    let failure = "staging failed exact version and ledger verification";
    const ready = await probeReady(origin, prefixes, {
      version,
      commit: identity.sourceSha,
      state,
    }).then(
      () => true,
      () => false,
    );
    if (ready) {
      let routes = 0;
      const passed = await probeRoutes(origin, {
        expectedVersionId: version,
        expectedCutoverRenderer: renderer,
        onRoute: () => {
          routes += 1;
        },
      });
      if (passed) {
        assert.ok(routes > 0, "isolated route smoke ran no checks");
        return routes;
      }
      failure = "isolated public-route smoke failed";
    }
    if (attempt === attempts) throw new Error(failure);
    console.info(`Isolated serving attempt ${attempt}/${attempts}: ${failure}; retrying`);
    await wait(10_000);
  }
}

export function verifyStagedBindings(version, id, config) {
  assert.ok(
    version?.id === id && Array.isArray(version.resources?.bindings),
    "staged bindings unavailable",
  );
  const bindings = new Map();
  for (const binding of version.resources.bindings) {
    if (bindings.has(binding.name)) throw new Error("staged bindings contain duplicate names");
    bindings.set(binding.name, binding);
  }
  for (const name of ["DB", "BOT_DB", "SYNC_EVENT_QUEUE", "INTERNAL_ACTION_QUEUE"]) {
    assert.ok(!bindings.has(name), "isolated staging has an external binding");
  }
  assert.ok(!bindings.has("BOT_ENDPOINT_URL"), "isolated staging has a bot endpoint");
  for (const name of ["DATABASE_URL", ...REQUIRED_PRODUCTION_SECRETS]) {
    assert.equal(bindings.get(name)?.type, "secret_text", "missing synthetic secret binding");
  }
  const operator = bindings.get("OPS_CONTROL_TOKEN");
  if (config.vars.KIT_ROUTE_ADMIN === "true") assert.equal(operator?.type, "secret_text");
  else assert.equal(operator, undefined);
  assert.ok(bindings.has("CF_VERSION_METADATA"), "staged version metadata binding missing");
  for (const flag of new Set([
    ...KIT_ROUTE_FLAGS,
    ...Object.keys(EMBER_CUTOVER_VARS),
    ...Object.keys(CATALOG_CUTOVER_VARS),
    ...CATALOG_BROWSE_FLAGS,
    "DEALS_PRODUCT_MAP",
    "GAME_RANKS_ENABLED",
    GAME_REVIEWS_BINDING,
    "GAME_EXTRAS_ENABLED",
  ])) {
    const expected = config.vars[flag];
    assert.equal(bindings.get(flag)?.text, expected, "staged rollout flag differs");
    if (expected === undefined) assert.ok(!bindings.has(flag), "unexpected staged rollout flag");
  }
}

function context(env) {
  assert.ok(
    env.GITHUB_ACTIONS === "true" &&
      env.RUNNER_ENVIRONMENT === "github-hosted" &&
      env.GITHUB_REF === "refs/heads/main" &&
      env.GITHUB_EVENT_NAME === "workflow_dispatch",
    "isolated staging requires the protected main dispatch",
  );
  const runId = env.GITHUB_RUN_ID;
  const runAttempt = env.GITHUB_RUN_ATTEMPT;
  assert.ok(
    ["all-off", "ember", "admin", "auth", "catalog"].includes(cutoverProfile),
    "invalid isolated cutover profile",
  );
  const names = fixtureNames(runId, runAttempt);
  return {
    identity: {
      sourceSha: env.GITHUB_SHA,
      runId,
      runAttempt,
      digest: env.CUTOVER_PACKET_DIGEST,
    },
    names,
    worker: `${STAGING_WORKER}-${names.suffix}`,
    claim: join(env.RUNNER_TEMP, "kit-cutover-claimed.json"),
  };
}

function databaseUrl() {
  return fixtureDatabase(
    process.env.KIT_CUTOVER_TEST_DATABASE_URL,
    process.env.KIT_CUTOVER_TEST_DATABASE_HOST,
  );
}

export async function cleanup(
  { claim, worker, names },
  workerApi,
  database,
  dropFixture = removeFixture,
) {
  const marker = await readFile(claim, "utf8").catch((error) => {
    if (error.code === "ENOENT") return null;
    throw new Error("Could not read isolated cleanup claim");
  });
  if (marker === null) return;
  if (marker !== worker) throw new Error("Isolated cleanup claim mismatch");

  const failures = [];
  const target = `scripts/${worker}`;
  try {
    const api = workerApi ?? cloudflare();
    if ((await api(`${target}/settings`)) !== null) {
      await api(target, "DELETE");
      assert.ok((await api(`${target}/settings`)) === null, "isolated Worker cleanup failed");
    }
  } catch {
    failures.push("Worker");
  }
  try {
    await dropFixture(database ?? databaseUrl(), names);
  } catch {
    failures.push("database and login");
  }
  if (failures.length) {
    throw new Error(`Could not verify isolated cleanup: ${failures.join(", ")}`);
  }
  await rm(claim).catch(() => {
    throw new Error("Could not clear isolated cleanup claim");
  });
}

async function deployPacket(dir, scratch, proof, origin, inputs, api, credentials, cutoverProfile) {
  const { runtimeUrl, SESSION_SECRET, OPS_CONTROL_TOKEN } = credentials;
  const { worker, identity, configs } = proof;
  const baseline = baselineFor(cutoverProfile);
  const tag = `${identity.sourceSha}-${identity.runId}-${identity.runAttempt}`;
  const secretsFile = join(scratch, "synthetic-bindings.json");
  const secretBindings = {
    DATABASE_URL: runtimeUrl.href,
    SESSION_SECRET,
    DISCORD_CLIENT_SECRET: "synthetic",
    DISCORD_BOT_TOKEN: "synthetic",
  };
  const writeSecrets = (path, values) =>
    writeFile(path, JSON.stringify(values), { flag: "wx", mode: 0o600 });
  await writeSecrets(secretsFile, secretBindings);
  const operatorSecrets = join(scratch, "admin-bindings.json");
  if (OPS_CONTROL_TOKEN)
    await writeSecrets(operatorSecrets, { ...secretBindings, OPS_CONTROL_TOKEN });
  delete process.env.KIT_CUTOVER_TEST_DATABASE_URL;
  for (const profile of [baseline, "kit"]) {
    const artifact = profile === "hono" ? "hono" : "kit";
    const directory = join(dir, artifact);
    const mode = profile === "kit" ? cutoverProfile : profile === "hono" ? "all-off" : profile;
    const config = stagingConfig(
      artifact,
      inputs,
      worker,
      origin,
      mode,
      profile === "kit" && proof.gameReviews,
    );
    const configPath = join(directory, configFor(profile));
    const credentialsPath = config.vars.KIT_ROUTE_ADMIN === "true" ? operatorSecrets : secretsFile;
    const configText = JSON.stringify(config);
    configs[profile] = sha256(configText);
    await writeFile(configPath, configText, { flag: "wx" });
    console.info(`Uploading isolated ${profile} version`);
    if (profile === baseline) {
      wrangler(artifact, [
        "deploy",
        "--config",
        configPath,
        "--no-bundle",
        "--upload-source-maps=false",
        "--tag",
        tag,
        "--secrets-file",
        credentialsPath,
      ]);
      proof[baseline] = liveVersion(
        JSON.parse(wrangler(artifact, ["deployments", "list", "--config", configPath, "--json"])),
      );
    } else {
      proof.kit = uploadVersion(profile, directory, config, tag, {
        secretsFile: credentialsPath,
        output: join(scratch, "kit.jsonl"),
      });
    }
    console.info(`Checking isolated ${profile} bindings for version ${proof[profile]}`);
    verifyStagedBindings(
      await api(`scripts/${worker}/versions/${proof[profile]}`),
      proof[profile],
      config,
    );
  }
}

async function verifyCatalogServing(origin, enabled, steamExtras) {
  const gamePath = "/games/cyberpunk-2077";
  const fetchRoute = async (path, status, method = "GET") => {
    const response = await fetch(new URL(path, origin), {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(response.status, status, `unexpected staged catalog status for ${method} ${path}`);
    return response;
  };
  const fetchPage = async (path, status) => (await fetchRoute(path, status)).text();
  const status = enabled ? 200 : 404;
  const gameMarkdownPath = `${gamePath}.md`;
  const [
    deals,
    game,
    sitemap,
    dealsMarkdown,
    dealsHead,
    discovery,
    gameMarkdown,
    gameHead,
    missing,
  ] = await Promise.all([
    fetchPage("/deals", status),
    fetchPage(gamePath, status),
    fetchPage("/sitemap_index.xml", 200),
    fetchRoute("/deals.md", status),
    fetchRoute("/deals.md", status, "HEAD"),
    fetchPage("/llms.txt", 200),
    fetchRoute(gameMarkdownPath, status),
    fetchRoute(gameMarkdownPath, status, "HEAD"),
    fetchRoute("/games/missing-cutover-fixture.md", 404),
  ]);
  assert.equal(discovery.includes(String(new URL("/deals.md", origin))), enabled);
  for (const [get, head] of [
    [dealsMarkdown, dealsHead],
    [gameMarkdown, gameHead],
  ]) {
    assert.equal(await head.text(), "");
    for (const header of ["etag", "link", "cache-control", "x-robots-tag"]) {
      assert.equal(head.headers.get(header), get.headers.get(header), header);
    }
    if (enabled) {
      assert.equal(get.headers.get("content-type"), "text/markdown; charset=utf-8");
      assert.equal(head.headers.get("content-type"), get.headers.get("content-type"));
    }
  }
  for (const response of [dealsMarkdown, gameMarkdown, missing]) {
    assert.equal(response.headers.get("x-robots-tag"), "noindex, nofollow");
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
  for (const path of ["/deals", gamePath])
    assert.equal(sitemap.includes(`<loc>${new URL(path, origin)}</loc>`), enabled);
  const [dealsBody, gameBody] = await Promise.all([
    dealsMarkdown.text(),
    gameMarkdown.text(),
    missing.text(),
  ]);
  if (enabled) {
    assert.match(deals, /<link rel="alternate" type="text\/markdown"[^>]*href="\/deals\.md"/);
    assert.match(deals, /store\.steampowered\.com\/app\/1091500/);
    assert.match(game, /Catalog cutover fixture/);
    assert.match(game, /www\.igdb\.com/);
    assert.equal(
      dealsMarkdown.headers.get("link"),
      `<${new URL("/deals", origin)}>; rel="canonical"`,
    );
    assert.match(
      dealsBody,
      /Catalog cutover fixture.+store\.steampowered\.com\/app\/1091500.+USD\s12\.34/,
    );
    assert.match(dealsBody, /Disclosure: Together We Own/);
    assert.match(dealsBody, /Game data by IGDB\.com/);
    assert.match(
      game,
      /<link rel="alternate" type="text\/markdown"[^>]*href="\/games\/cyberpunk-2077\.md"/,
    );
    assert.equal(
      gameMarkdown.headers.get("link"),
      `<${new URL(gamePath, origin)}>; rel="canonical"`,
    );
    assert.match(gameBody, /^# Catalog cutover fixture\n/);
    assert.match(gameBody, /\[View on IGDB\.com\]\(https:\/\/www\.igdb\.com(?:\/games\/[^)]+)?\)/);
    if (steamExtras) {
      assert.match(game, /id="game-steam-store"/);
      assert.match(game, /Steam platforms/);
      const miss = await fetchPage("/games/stardew-valley", 200);
      assert.match(miss, /Steam cache miss fixture/);
      assert.doesNotMatch(miss, /id="game-steam-store"/);
      console.info("Isolated catalog rendered cached Steam details and served a cache miss");
    }
  }
}

export async function exercise(
  proof,
  prefixes,
  owner,
  names,
  origin,
  dir,
  secrets,
  {
    profile = cutoverProfile,
    steamExtras = false,
    runWrangler = wrangler,
    serve = verifyServed,
    ready = readReady,
    wait = delay,
    checkAdmin = assertStagedAdminServing,
    authJourney = stagedAuthJourney,
    checkEdge,
  } = {},
) {
  const catalog = profile === "catalog";
  const auth = profile === "auth" || catalog;
  const admin = profile === "admin" || auth;
  const ember = profile === "ember";
  const baseline = baselineFor(profile);
  const { identity, kit, checks } = proof;
  const fallback = proof[baseline];
  const artifact = admin ? "kit" : "hono";
  const config = join(dir, artifact, configFor(baseline));
  const run = (...args) => runWrangler(artifact, [...args, "--config", config]);
  const deployments = () => JSON.parse(run("deployments", "list", "--json"));
  const authCheck = auth
    ? authJourney({ origin, owner, secrets, authOnRollback: catalog })
    : undefined;
  const capture = async (state, step, version) => {
    assert.equal(liveVersion(deployments()), version);
    let renderer = admin || (ember && step === "kit") ? "kit" : "hono";
    if (catalog) renderer = step === "kit" ? "catalog" : "auth";
    else if (auth) renderer = step === "kit" ? "auth" : "auth-undo";
    else if (admin && step === "kit") renderer = "admin";
    const routes = await serve(origin, prefixes, identity, version, state, renderer);
    if (catalog) {
      await verifyCatalogServing(origin, step === "kit", steamExtras);
      await verifyReviewServing(origin, step === "kit" && proof.gameReviews === true);
    }
    proof.routeCount ??= routes;
    assert.equal(routes, proof.routeCount, "staged smoke route coverage changed");
    checks.push({ state, step, version, status: 200, pending: 0, smoke: "passed" });
    console.info(`Isolated ${state} ${step}: ${version} passed ${routes} routes and readiness`);
    if (admin) await checkAdmin({ origin, owner, secrets, enabled: auth || step === "kit" });
    await authCheck?.(step);
  };
  for (const state of catalog ? [CATALOG_LEDGER_STATE] : admin ? ["1037"] : LEDGER_STATES) {
    if (!admin && state === "1037") {
      await advanceFixture(owner, prefixes[state], names.login, prefixes[1033].length);
    }
    await capture(state, baseline, fallback);
    assert.equal(liveVersion(deployments()), fallback);
    run("versions", "deploy", `${kit}@100%`, "--yes");
    try {
      await capture(state, "kit", kit);
      if (checkEdge) {
        await checkEdge();
        proof.eventsEdge = kit;
      }
      for (let i = 0; i < 3; i++) {
        await wait(20_000);
        await ready(origin, prefixes, { version: kit, commit: identity.sourceSha, state });
        proof.kitReadinessSamples += 1;
      }
    } finally {
      assert.equal(rollbackAction(deployments(), { expected: kit, target: fallback }), "rollback");
      run("rollback", fallback, "--yes");
    }
    await capture(state, "undo", fallback);
  }
  if (admin) proof.adminChecks = ADMIN_STAGING_CHECKS;
  if (auth) proof.authChecks = AUTH_STAGING_CHECKS;
}

export async function finalizeIsolatedCutover(owner, scratch, publishProof) {
  try {
    try {
      await owner?.end({ timeout: 0 });
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  } catch {
    throw new Error("Cutover staging failed during local fixture finalization");
  }
  await publishProof?.();
}

async function qualify(dir, proofPath, ctx) {
  const { identity, worker } = ctx;
  const inputs = await sourceInputs(".", { catalog: cutoverProfile === "catalog" });
  await verifyPackage(dir, identity, inputs);
  const prefixes = ledgerPrefixes(inputs.journal, cutoverProfile);
  const database = databaseUrl();
  const api = cloudflare();
  const subdomain = (await api("subdomain"))?.subdomain;
  assert.match(subdomain ?? "", /^[a-z0-9][a-z0-9-]{0,62}$/);
  const origin = `https://${worker}.${subdomain}.workers.dev`;
  assert.ok((await api(`scripts/${worker}/settings`)) === null, "isolated script already exists");
  await rehearseIsolatedCutover(
    dir,
    proofPath,
    ctx,
    {
      inputs,
      prefixes,
      database,
      api,
      origin,
      runnerTemp: process.env.RUNNER_TEMP,
      profile: cutoverProfile,
      gameReviews: process.env.ENABLE_GAME_REVIEWS === "true",
    },
    { allocate: createFixture, advance: advanceFixture, deploy: deployPacket, runChecks: exercise },
  );
}

export async function rehearseIsolatedCutover(
  dir,
  proofPath,
  { identity, worker, names, claim },
  { inputs, prefixes, database, api, origin, runnerTemp, profile, gameReviews = false },
  { allocate, advance, deploy, runChecks },
) {
  const catalog = profile === "catalog";
  assert.ok(!gameReviews || catalog, "game reviews require isolated catalog qualification");
  const steamExtras = catalog && inputs.kit.vars.GAME_EXTRAS_ENABLED === "true";
  const admin = profile === "admin" || profile === "auth" || catalog;
  const baseline = baselineFor(profile);
  const scratch = await mkdtemp(join(runnerTemp, "kit-cutover-staging-"));
  const proof = {
    schema: 1,
    identity,
    worker,
    configs: {},
    checks: [],
    kitReadinessSamples: 0,
    bindingCheck: `isolated-and-${profile}`,
    ...(gameReviews && { gameReviews }),
  };
  let owner;
  let publishProof;
  let phase = "synthetic database setup";
  try {
    const fixture = await allocate(database, names, () =>
      writeFile(claim, worker, { flag: "wx", mode: 0o600 }),
    );
    owner = fixture.owner;
    await advance(
      owner,
      prefixes[catalog ? CATALOG_LEDGER_STATE : admin ? "1037" : "1033"],
      names.login,
      0,
    );
    if (catalog) await seedCatalogFixture(owner, steamExtras);
    const secrets = {
      runtimeUrl: fixture.runtimeUrl,
      SESSION_SECRET: randomUUID(),
      ...(admin ? { OPS_CONTROL_TOKEN: randomUUID() } : {}),
    };
    phase = "same-script staged uploads";
    await deploy(dir, scratch, proof, origin, inputs, api, secrets, profile);
    phase = "exact readiness, route smoke and guarded undo";
    const eventsEdge = process.env.QUALIFY_EVENTS_EDGE === "true";
    assert.ok(!eventsEdge || catalog, "events edge qualification requires catalog");
    const checkEdge = eventsEdge
      ? () =>
          proveEventsEdge({
            proof,
            origin,
            owner,
            api,
            configPath: join(scratch, "events-edge.json"),
            sessionSecret: secrets.SESSION_SECRET,
          })
      : undefined;
    const checkOptions = { profile, steamExtras, checkEdge };
    await runChecks(proof, prefixes, owner, names, origin, dir, secrets, checkOptions);
    publishProof = async () => {
      verifyStagingProof(proof, {
        ...identity,
        mode: profile === "all-off" ? "kit" : profile,
        gameReviews,
        eventsEdge,
      });
      await writeFile(proofPath, JSON.stringify(proof), { flag: "wx" });
    };
  } catch (error) {
    // Report only the operation and numeric provider code from Wrangler.
    const detail = error instanceof WranglerOperationError ? ` (${error.message})` : "";
    throw new Error(`Cutover staging failed during ${phase}${detail}`);
  } finally {
    await finalizeIsolatedCutover(owner, scratch, publishProof);
  }
  console.info(
    `Isolated ${profile} pin ${identity.runId}:${identity.runAttempt}:${identity.digest}, baseline ${proof[baseline]}, candidate ${proof.kit}`,
  );
}

export async function runIsolatedCutover(
  [packet, proofPath],
  env,
  { qualifyPacket, cleanupAttempt },
) {
  const ctx = context(env);
  if (packet === "--cleanup") {
    await cleanupAttempt(ctx);
  } else {
    await qualifyPacket(packet, proofPath, ctx);
  }
}

if (import.meta.main) {
  await runIsolatedCutover(process.argv.slice(2), process.env, {
    qualifyPacket: qualify,
    cleanupAttempt: cleanup,
  });
}
