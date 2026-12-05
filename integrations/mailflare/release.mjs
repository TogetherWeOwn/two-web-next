import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { assertProductionHold, assertProductionRequest } from "../../ci/production-deploy-gate.mjs";
import { liveVersion, previousVersion } from "../../ci/rollback-target.mjs";

const live = "mailflare";
const domains = ["webmail.two.gg", "webmail.channelx.xyz"];
const liveDb = "afd87e69-c136-4807-9711-5e954eef46fc";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const rum = { MAILFLARE_RUM_ENABLED: "false" };

export function fixtureConfig(source, { name, origin, db }, bootstrap) {
  assert.ok(
    /^ts-two-web-next-[a-z0-9]{1,24}-mailflare$/.test(name) && uuid.test(db) && db !== liveDb,
  );
  assert.ok(new RegExp(`^https://${name}\\.[a-z0-9-]+\\.workers\\.dev$`).test(origin));
  // Allow only the runtime fields needed by sign-in. Never inherit upstream mail bindings.
  const { compatibility_date, compatibility_flags, rules } = source;
  return {
    name,
    main: "index.js",
    compatibility_date,
    compatibility_flags,
    rules,
    assets: { directory: "../client", binding: "ASSETS", not_found_handling: "none" },
    durable_objects: { bindings: [{ name: "REALTIME", class_name: "RealtimeHub" }] },
    no_bundle: true,
    workers_dev: true,
    preview_urls: false,
    ...(bootstrap && { migrations: [{ tag: "v1", new_sqlite_classes: ["RealtimeHub"] }] }),
    vars: { ...rum, APP_URL: origin, TURNSTILE_SECRET_KEY: "1x0000000000000000000000000000000AA" },
    d1_databases: [
      {
        binding: "DB",
        database_name: `${name}-d1`,
        database_id: db,
        migrations_dir: "../../drizzle/migrations",
      },
    ],
  };
}

export function productionConfig(source) {
  const { configPath, userConfigPath, migrations, ...config } = source;
  const inbound = config.queues.consumers.find(({ queue }) => queue === "mailflare-inbound");
  assert.ok(config.name === live && inbound, "Upstream mail overlay inputs changed");
  return {
    ...config,
    name: live,
    no_bundle: true,
    keep_vars: true,
    workers_dev: false,
    preview_urls: false,
    vars: rum,
    triggers: { crons: ["*/5 * * * *"] },
    d1_databases: [{ ...config.d1_databases[0], database_id: liveDb }],
    queues: {
      ...config.queues,
      consumers: config.queues.consumers.map((entry) =>
        entry === inbound
          ? { ...inbound, max_retries: 100, dead_letter_queue: "mailflare-inbound-dlq" }
          : entry,
      ),
    },
  };
}

function cloudflare(env) {
  assert.ok(/^[a-f0-9]{32}$/.test(env.CLOUDFLARE_ACCOUNT_ID) && env.CLOUDFLARE_API_TOKEN);
  return async (path, method = "GET", data, allowMissing = false) => {
    const response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/${path}`,
      {
        method,
        body: JSON.stringify(data),
        redirect: "error",
        signal: AbortSignal.timeout(20_000),
        headers: {
          Authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}`,
          "Content-Type": "application/json",
        },
      },
    );
    if (allowMissing && response.status === 404) return null;
    if (response.status === 204) return true;
    const body = await response.json();
    assert.ok(
      response.ok && body.success && body.result !== undefined,
      `Cloudflare ${method} ${path}: HTTP ${response.status}`,
    );
    return body.result;
  };
}

function worker(cf, name) {
  const path = `workers/scripts/${name}`;
  return {
    path,
    history: async () => (await cf(`${path}/deployments`)).deployments,
    version: (id) => cf(`${path}/versions/${id}`),
    allocate: (id) =>
      cf(`${path}/deployments`, "POST", {
        strategy: "percentage",
        versions: [{ version_id: id, percentage: 100 }],
      }),
  };
}

async function changeVersion(api, expected, next, smoke, restoreSmoke) {
  const active = async () => liveVersion(await api.history());
  assert.ok(
    uuid.test(expected) && uuid.test(next) && expected !== next && (await active()) === expected,
    "Active version differs from the expected full allocation",
  );
  console.log(`Allocating ${next} at 100%; previous ${expected}`);
  try {
    await api.allocate(next);
    assert.ok((await active()) === next, "Requested allocation did not take effect");
    await smoke();
    assert.ok((await active()) === next, "Allocation changed during smoke");
  } catch (error) {
    if (!restoreSmoke) throw error;
    const serving = await active();
    assert.ok(
      serving === expected || serving === next,
      "Refusing to overwrite an intervening deployment",
    );
    if (serving === next) await api.allocate(expected);
    assert.ok((await active()) === expected, "Failed to restore the prior version");
    await restoreSmoke();
    console.log(`Restored and smoked ${expected}`);
    throw error;
  }
}

async function smoke(origins, off) {
  for (let attempt = 1; ; attempt++) {
    try {
      for (const origin of origins) {
        for (const headers of [{}, { "Sec-GPC": "1" }]) {
          const page = await fetch(`${origin}/login`, {
            headers,
            redirect: "manual",
            signal: AbortSignal.timeout(10_000),
          });
          const html = await page.text();
          assert.ok(
            page.status === 200 && /sign in/i.test(html),
            "Anonymous login document failed",
          );
          assert.ok(
            !(off || headers["Sec-GPC"]) || !/cloudflareinsights\.com|data-cf-beacon/i.test(html),
            "Unexpected Web Analytics beacon",
          );
        }
        const auth = await fetch(`${origin}/api/auth/me`, {
          redirect: "manual",
          signal: AbortSignal.timeout(10_000),
        });
        await auth.body?.cancel();
        assert.ok(auth.status === 401, "Anonymous session probe failed");
      }
      return;
    } catch (error) {
      if (attempt === 5) throw error;
      await wait(3000);
    }
  }
}

function wrangler(config, args, output = "") {
  const { GH_TOKEN, GITHUB_TOKEN, ...env } = process.env;
  const result = spawnSync(resolve("node_modules/.bin/wrangler"), [...args, "--config", config], {
    env: {
      ...env,
      CI: "true",
      WRANGLER_SEND_METRICS: "false",
      WRANGLER_WRITE_LOGS: "false",
      WRANGLER_OUTPUT_FILE_PATH: output,
    },
    timeout: 240_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  assert.ok(
    result.status === 0,
    `Wrangler ${args.slice(0, 2).join(" ")} failed (status ${result.status})`,
  );
}

async function upload(api, config, hash, output) {
  wrangler(config, ["versions", "upload", "--no-bundle", "--tag", hash], output);
  const receipts = (await readFile(output, "utf8"))
    .trim()
    .split("\n")
    .map((row) => JSON.parse(row))
    .filter(({ type }) => type === "version-upload");
  assert.ok(
    receipts.length === 1 && uuid.test(receipts[0].version_id),
    "Expected one version upload receipt",
  );
  const version = await api.version(receipts[0].version_id);
  assert.ok(
    version.id === receipts[0].version_id && version.annotations?.["workers/tag"] === hash,
    "Version tag differs from the qualified archive digest",
  );
  return version;
}

const bindings = ({ resources }) =>
  resources.bindings.toSorted((a, b) => a.name.localeCompare(b.name));
export function verifyFixture(version, db) {
  const actual = bindings(version);
  assert.deepEqual(
    actual.map(({ name }) => name),
    ["APP_URL", "ASSETS", "DB", "MAILFLARE_RUM_ENABLED", "REALTIME", "TURNSTILE_SECRET_KEY"],
  );
  assert.ok(
    actual[2].id === db && db !== liveDb && actual[3].text === "false",
    "Fixture bindings differ",
  );
}

async function rehearse(cf, source, config, work, hash, key) {
  assert.ok(/^[a-z0-9]{1,24}$/.test(key), "Invalid fixture key");
  const name = `ts-two-web-next-${key}-mailflare`;
  const api = worker(cf, name);
  const dbName = `${name}-d1`;
  const { subdomain } = await cf("workers/subdomain");
  const origin = `https://${name}.${subdomain}.workers.dev`;
  assert.ok(
    (await cf(`${api.path}/settings`, "GET", undefined, true)) === null,
    "Fixture Worker already exists",
  );
  assert.ok(
    !(await cf(`d1/database?name=${dbName}`)).some((db) => db.name === dbName),
    "Fixture D1 already exists",
  );
  const created = await cf("d1/database", "POST", { name: dbName });
  const db = created.uuid;
  assert.ok(uuid.test(db) && db !== liveDb, "Cloudflare returned an unsafe D1 identifier");
  const target = { name, origin, db };
  const check = () => smoke([origin], true);
  try {
    assert.equal(created.name, dbName);
    await writeFile(config, JSON.stringify(fixtureConfig(source, target, true)), { flag: "wx" });
    wrangler(config, ["d1", "migrations", "apply", "DB", "--remote"]);
    const rows = await cf(`d1/database/${db}/query`, "POST", {
      sql: "INSERT INTO users (id,email,password_hash,name,role,is_primary_admin,created_at) VALUES (?,?,?,?,?,?,?)",
      params: [
        "fixture",
        "fixture@example.invalid",
        "disabled-fixture-hash",
        "Fixture",
        "admin",
        1,
        1796432400,
      ],
    });
    assert.ok(rows.length === 1 && rows[0].success, "Synthetic seed failed");
    wrangler(config, ["deploy", "--no-bundle"]);
    const baseline = liveVersion(await api.history());
    verifyFixture(await api.version(baseline), db);
    const routes = await cf(`workers/domains?service=${name}`);
    const sub = await cf(`${api.path}/subdomain`);
    assert.ok(routes.length === 0 && sub.enabled && sub.previews_enabled === false);
    await check();
    await writeFile(config, JSON.stringify(fixtureConfig(source, target, false)));
    const candidate = await upload(api, config, hash, join(work, "first.jsonl"));
    verifyFixture(candidate, db);
    await changeVersion(api, baseline, candidate.id, check, check);
    const next = await upload(api, config, hash, join(work, "second.jsonl"));
    verifyFixture(next, db);
    const failure = new Error("Deliberately failed candidate smoke");
    await assert.rejects(
      changeVersion(
        api,
        candidate.id,
        next.id,
        async () => {
          await check();
          throw failure;
        },
        check,
      ),
      (error) => error === failure,
    );
    console.log(
      `Qualified ${hash} by promoting ${candidate.id} and restoring it after failed smoke of ${next.id}`,
    );
  } finally {
    const cleanup = await Promise.allSettled(
      [
        [api.path, `${api.path}/settings`],
        [`d1/database/${db}`, `d1/database/${db}`],
      ].map(async ([path, read]) => {
        await cf(path, "DELETE", undefined, true);
        assert.ok(
          (await cf(read, "GET", undefined, true)) === null,
          `Disposable resource remains: ${path}`,
        );
      }),
    );
    assert.ok(
      cleanup.every(({ status }) => status === "fulfilled"),
      "Fixture cleanup failed; check the hourly sweep",
    );
    console.log("Worker and D1 delete readbacks confirmed both absent");
  }
}

async function verifyTopology(cf, path) {
  const crons = (await cf(`${path}/schedules`)).schedules.map(({ cron }) => cron);
  assert.deepEqual(crons, ["*/5 * * * *"]);
  const sub = await cf(`${path}/subdomain`);
  assert.ok(
    sub.enabled === false && sub.previews_enabled === false,
    "Unexpected production subdomain settings",
  );
  const custom = await cf(`workers/domains?service=${live}`);
  assert.deepEqual(custom.map(({ hostname }) => hostname).sort(), domains.toSorted());
}

async function run(env, operation, archive) {
  const fixture = operation === "rehearse";
  const expected = env.MAILFLARE_EXPECTED_VERSION;
  if (fixture) {
    assert.ok(
      !expected && !env.MAILFLARE_ROLLBACK_VERSION,
      "Production version inputs are forbidden in rehearsal",
    );
  } else {
    assertProductionRequest(env);
    assert.ok(
      ["promote", "rollback"].includes(operation) &&
        env.GITHUB_REF_PROTECTED === "true" &&
        env.GITHUB_REPOSITORY === "TogetherWeOwn/two-web-next" &&
        env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
        env.GITHUB_RUN_ATTEMPT === "1" &&
        uuid.test(expected),
      "Mailflare requires a protected main dispatch",
    );
    if (operation === "promote") assertProductionHold(env);
  }
  const cf = cloudflare(env);
  if (operation === "rollback")
    return protectedRelease(cf, expected, { restore: env.MAILFLARE_ROLLBACK_VERSION });
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(archive)) digest.update(chunk);
  const hash = digest.digest("hex");
  assert.ok(hash === env.MAILFLARE_ARCHIVE_SHA256, "Archive bytes differ from the approved digest");
  const work = await mkdtemp(join(tmpdir(), "mailflare-release-"));
  try {
    const tar = spawnSync(
      "tar",
      ["--no-same-owner", "--no-same-permissions", "-xzf", archive, "-C", work],
      { timeout: 60_000 },
    );
    assert.ok(tar.status === 0, "Could not extract qualified archive");
    const source = JSON.parse(await readFile(join(work, "dist/server/wrangler.json"), "utf8"));
    const config = join(work, "dist/server/mailflare-release.json");
    if (fixture) {
      await rehearse(cf, source, config, work, hash, env.MAILFLARE_FIXTURE_KEY);
      return;
    }
    await protectedRelease(cf, expected, { source, config, hash, work });
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

function rumFlag(version) {
  return bindings(version).find(({ name }) => name === "MAILFLARE_RUM_ENABLED")?.text;
}

async function protectedRelease(cf, expected, { restore, source, config, hash, work }) {
  const api = worker(cf, live);
  const check = (off) => async () => {
    await verifyTopology(cf, api.path);
    await smoke(
      domains.map((host) => `https://${host}`),
      off,
    );
  };
  if (!source) {
    assert.ok(
      previousVersion(await api.history()) === restore,
      "Rollback target must be the previous full version",
    );
    return changeVersion(
      api,
      expected,
      restore,
      check(rumFlag(await api.version(restore)) !== "true"),
    );
  }
  await verifyTopology(cf, api.path);
  const baseline = await api.version(expected);
  assert.ok(baseline.id === expected && liveVersion(await api.history()) === expected);
  assert.ok(
    bindings(baseline).some(({ name, id }) => name === "DB" && id === liveDb) &&
      bindings(baseline).some(
        ({ name, type }) => name === "TURNSTILE_SECRET_KEY" && type === "secret_text",
      ),
    "Live Mailflare database or Turnstile verification binding differs",
  );
  await writeFile(config, JSON.stringify(productionConfig(source)), { flag: "wx" });
  const candidate = await upload(api, config, hash, join(work, "upload.jsonl"));
  const retained = (version) =>
    bindings(version)
      .filter(({ name }) => name !== "MAILFLARE_RUM_ENABLED")
      .map((binding) =>
        binding.type === "assets" ? { name: binding.name, type: binding.type } : binding,
      );
  assert.ok(
    rumFlag(candidate) === "false" && isDeepStrictEqual(retained(baseline), retained(candidate)),
    "Candidate changed live bindings or failed to de-activate analytics",
  );
  await changeVersion(
    api,
    expected,
    candidate.id,
    check(true),
    check(rumFlag(baseline) !== "true"),
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run(process.env, ...process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
