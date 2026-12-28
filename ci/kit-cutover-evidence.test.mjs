import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { first, preRollback, soakEnv, trustedReads } from "../test/fixtures/staging-soak-http.mjs";
import { verifyOrdinaryLedger } from "./check-production-secrets.mjs";
import { verifyUndoVersion } from "./db-readiness-projection.mjs";
import { minifyCutoverModule } from "./kit-cutover-adapter.mjs";
import {
  inventory,
  ledgerPrefixes,
  sourceInputs,
  verifyPackage,
  verifyReady,
  writeManifest,
} from "./kit-cutover-evidence.mjs";
import { packageCutover } from "./kit-cutover-package.mjs";
import { STAGING_ORIGIN } from "./operator-constants.mjs";
import { KIT_ROUTE_FLAGS, verifyAllocationSoak } from "./production-deploy-gate.mjs";
import { deploymentTarget } from "./staging-deploy-gate.mjs";
import { resolveStagingCandidate } from "./staging-provenance.mjs";
import { sha256 } from "./worker-bundle-evidence.mjs";

const sourceSha = "a".repeat(40);
const digest = "b".repeat(64);
const undoDigest = "c".repeat(64);
const hono = "11111111-1111-1111-1111-111111111111";
const kit = "22222222-2222-2222-2222-222222222222";
const identity = { sourceSha, runId: "21", runAttempt: "3", digest };
const inputs = await sourceInputs();
const ledgerJournal = inputs.journal;

test("cutover minification keeps names, exports, and legal comments", async () => {
  const source = `
/*! Fixture license */
class WorkerFixtureError extends Error {}
function makeError() {
  return new WorkerFixtureError("fixture");
}
export default { fetch: function fixtureFetch() { return makeError(); } };
export { makeError };
`;
  const code = await minifyCutoverModule(source, "fixture.js");
  assert.match(code, /\/\*! Fixture license \*\//);
  const module = await import(`data:text/javascript,${encodeURIComponent(code)}`);
  assert.equal(module.makeError.name, "makeError");
  assert.equal(module.default.fetch.name, "fixtureFetch");
  assert.equal(module.default.fetch().constructor.name, "WorkerFixtureError");
  const facade = await minifyCutoverModule('export * from "./kit-adapter.js";', "_worker.js");
  assert.match(facade, /export\*from"\.\/kit-adapter\.js"/);
});

test("packaging refuses installed Kit asset drift after parity", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "cutover-packaging-test-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const repo = join(scratch, "repo");
  const assets = join(scratch, "installed/cloudflare");
  const asset = join(assets, "_app/immutable/fixture.js");
  const name = "two-web-next-production";
  const wrangler = { version: "1.2.3" };
  const sourceFiles = {
    "wrangler.jsonc": {
      assets: { run_worker_first: true },
      env: { production: { name, main: "src/worker.ts" } },
    },
    "web/wrangler.production.jsonc": {
      name,
      main: ".svelte-kit/cloudflare/_worker.js",
      vars: Object.fromEntries(KIT_ROUTE_FLAGS.map((flag) => [flag, "false"])),
      triggers: { crons: [] },
      workers_dev: false,
      preview_urls: false,
      assets: { directory: ".svelte-kit/cloudflare", run_worker_first: true },
    },
    "drizzle/meta/_journal.json": { entries: [] },
    "package-lock.json": { packages: { "node_modules/wrangler": wrangler } },
    "node_modules/wrangler/package.json": wrangler,
  };
  for (const [file, data] of Object.entries(sourceFiles)) {
    const path = join(repo, file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(data));
  }
  await mkdir(join(repo, "public"));
  await writeFile(join(repo, "public/fixture.txt"), "synthetic Hono asset");
  await mkdir(join(repo, "node_modules/.bin"));
  await writeFile(
    join(repo, "node_modules/.bin/wrangler"),
    "#!/bin/sh\nprintf 'invoked\\n' > wrangler-invoked\nexit 1\n",
    { mode: 0o755 },
  );

  await mkdir(dirname(asset), { recursive: true });
  await writeFile(join(assets, "_worker.js"), "synthetic Kit facade");
  await writeFile(join(assets, "kit-adapter.js"), "synthetic Kit adapter");
  await writeFile(asset, "parity-approved asset bytes");
  const files = Object.fromEntries(
    Object.entries(await inventory(assets)).map(([path, hash]) => [`cloudflare/${path}`, hash]),
  );
  const context = { sourceSha, runId: identity.runId, runAttempt: identity.runAttempt };
  const output = join(scratch, "github-output");
  const summary = join(scratch, "github-summary");
  await writeFile(output, "");
  await writeFile(summary, "");
  for (const [key, value] of Object.entries({
    RUNNER_TEMP: scratch,
    GITHUB_OUTPUT: output,
    GITHUB_STEP_SUMMARY: summary,
  })) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    process.env[key] = value;
  }

  for (const [change, mutate] of [
    ["changed", () => writeFile(asset, "changed after parity")],
    ["missing", () => rm(asset)],
  ]) {
    await t.test(`${change} asset`, async () => {
      await mutate();
      const packet = join(scratch, `packet-${change}`);
      await assert.rejects(packageCutover(packet, repo, { assets }, { files }, context), {
        code: "ERR_ASSERTION",
        message: /^installed Kit assets drifted after parity\b/,
      });
      await assert.rejects(lstat(join(packet, "manifest.json")), { code: "ENOENT" });
      await assert.rejects(lstat(join(repo, "wrangler-invoked")), { code: "ENOENT" });
      assert.equal(await readFile(output, "utf8"), "");
      assert.equal(await readFile(summary, "utf8"), "");
    });
  }
});

test("cutover inventory bounds entries across directories even for tiny files", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "cutover-inventory-count-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  assert.deepEqual(await inventory(scratch), {});
  const invalidName = join(scratch, "bad name");
  await writeFile(invalidName, "x");
  await assert.rejects(inventory(scratch), /unsafe cutover asset name/);
  await rm(invalidName);

  const fileDigest = sha256("x");
  const expected = {};
  for (const directory of ["assets", "modules"]) {
    await mkdir(join(scratch, directory));
    for (let index = 0; index < 255; index += 1) {
      const name = `${directory}/file-${index}`;
      await writeFile(join(scratch, name), "x");
      expected[name] = fileDigest;
    }
  }
  assert.deepEqual(await inventory(scratch), expected);

  const extra = join(scratch, "assets", "extra");
  await writeFile(extra, "x");
  await assert.rejects(inventory(scratch), /cutover package entry count limit/);
  await rm(extra);
  await mkdir(extra);
  await assert.rejects(inventory(scratch), /cutover package entry count limit/);

  await writeFile(join(scratch, "assets", "one-more"), "x");
  const { default: fs } = await import("node:fs/promises");
  const { syncBuiltinESMExports } = await import("node:module");
  const openDirectory = fs.opendir;
  let entriesRead = 0;
  const probe = t.mock.method(fs, "opendir", async (path) => {
    const directory = await openDirectory(path);
    return (async function* () {
      for await (const entry of directory) {
        entriesRead += 1;
        yield entry;
      }
    })();
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(inventory(scratch), /cutover package entry count limit/);
    assert.equal(entriesRead, 513);
  } finally {
    probe.mock.restore();
    syncBuiltinESMExports();
  }
});

async function writePacketFixture(dir, extraNames = []) {
  for (const profile of ["hono", "kit"]) {
    await mkdir(join(dir, profile, "modules"), { recursive: true });
    await mkdir(join(dir, profile, "assets"));
    await writeFile(join(dir, profile, "assets", ".assetsignore"), "fixture");
    for (const name of extraNames) {
      await writeFile(join(dir, profile, name), `${profile}/${name}`);
    }
  }
  await writeFile(join(dir, "hono/modules/worker.js"), "pure Hono");
  await writeFile(join(dir, "kit/modules/_worker.js"), "facade");
  await writeFile(join(dir, "kit/modules/kit-adapter.js"), "Kit adapter");
  const context = { sourceSha, runId: identity.runId, runAttempt: identity.runAttempt };
  return { ...context, digest: await writeManifest(dir, context, inputs) };
}

test("cutover inventory preserves filenames shared with object properties", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "cutover-inventory-names-test-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const names = ["__proto__", "constructor", "hasOwnProperty", "toString", "assets/__proto__"];
  const pin = await writePacketFixture(scratch, names);
  const manifest = await verifyPackage(scratch, pin, inputs);
  for (const profile of ["hono", "kit"]) {
    const files = await inventory(join(scratch, profile));
    for (const name of names) {
      const path = `${profile}/${name}`;
      const digest = createHash("sha256").update(path).digest("hex");
      assert.equal(Object.getOwnPropertyDescriptor(files, name)?.value, digest, path);
    }
    assert.deepEqual(manifest.files[profile], files);
  }
});

test("cutover package inventory rejects an external symlink before reading it", async (t) => {
  const { default: fs, symlink } = await import("node:fs/promises");
  const { syncBuiltinESMExports } = await import("node:module");

  const scratch = await mkdtemp(join(tmpdir(), "cutover-package-symlink-test-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const packet = join(scratch, "packet");
  const asset = join(packet, "assets", "fixture.txt");
  const outside = join(scratch, "outside.txt");
  const bytes = "synthetic packaged asset";
  await mkdir(join(packet, "assets"), { recursive: true });
  await writeFile(asset, bytes);
  await writeFile(outside, bytes);

  const read = t.mock.method(fs, "readFile");
  syncBuiltinESMExports();
  try {
    assert.deepEqual(await inventory(packet), { "assets/fixture.txt": sha256(bytes) });
    assert.equal(read.mock.callCount(), 1);
    assert.equal(read.mock.calls[0].arguments[0], asset);
    read.mock.resetCalls();

    await rm(asset);
    await symlink(outside, asset);
    await assert.rejects(inventory(packet), {
      code: "ERR_ASSERTION",
      message: "cutover package requires regular files",
    });
    assert.equal(read.mock.callCount(), 0);
  } finally {
    read.mock.restore();
    syncBuiltinESMExports();
  }
});

test("cutover packet refuses wrong bytes, package identity, or source config", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "cutover-packet-test-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const pin = await writePacketFixture(scratch);
  await verifyPackage(scratch, pin, inputs);
  await assert.rejects(verifyPackage(scratch, { ...pin, digest }, inputs), /manifest digest/);
  for (const [field, value] of [
    ["sourceSha", "d".repeat(40)],
    ["runId", "22"],
    ["runAttempt", "4"],
  ]) {
    await assert.rejects(
      verifyPackage(scratch, { ...pin, [field]: value }, inputs),
      new RegExp(field),
    );
  }
  await assert.rejects(
    verifyPackage(scratch, pin, {
      digests: { ...inputs.digests, honoConfig: digest },
    }),
    /config or journal digest/,
  );
  await assert.rejects(
    verifyPackage(scratch, pin, {
      ...inputs,
      honoBuild: { ...inputs.honoBuild, define: "__TWO_WEB_1033_COMPAT__:false" },
    }),
    /Hono build profile/,
  );
  await writeFile(join(scratch, "kit/modules/kit-adapter.js"), "changed");
  await assert.rejects(verifyPackage(scratch, pin, inputs), /kit bytes mismatch/);
  await writeFile(join(scratch, "kit/modules/kit-adapter.js"), "Kit adapter");
  await writeFile(join(scratch, "hono/assets/.assetsignore"), "changed Hono asset control file");
  await assert.rejects(verifyPackage(scratch, pin, inputs), /hono bytes mismatch/);
});

test("cutover packet publishes its digest after the summary", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "cutover-publication-test-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const repo = join(scratch, "repo");
  const name = "two-web-next-production";
  const wrangler = "1.2.3";
  const kitModules = { "_worker.js": "// fixture facade", "kit-adapter.js": "// fixture Kit" };
  const kitConfig = {
    name,
    main: ".svelte-kit/cloudflare/_worker.js",
    assets: { directory: ".svelte-kit/cloudflare", run_worker_first: true },
    workers_dev: false,
    preview_urls: false,
    triggers: { crons: [] },
    vars: Object.fromEntries(KIT_ROUTE_FLAGS.map((flag) => [flag, "false"])),
  };
  for (const [path, body] of Object.entries({
    "wrangler.jsonc": JSON.stringify({
      assets: { run_worker_first: true },
      env: { production: { name, main: "src/worker.ts" } },
    }),
    "web/wrangler.production.jsonc": JSON.stringify(kitConfig),
    "drizzle/meta/_journal.json": JSON.stringify({ entries: [] }),
    "package-lock.json": JSON.stringify({
      packages: { "node_modules/wrangler": { version: wrangler } },
    }),
    "node_modules/wrangler/package.json": JSON.stringify({ version: wrangler }),
    "public/index.html": "<p>Fixture Hono</p>",
    ...Object.fromEntries(
      Object.entries(kitModules).map(([path, body]) => [`installed/${path}`, body]),
    ),
  })) {
    const target = join(repo, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, body);
  }
  const stub = join(repo, "node_modules/.bin/wrangler");
  await mkdir(dirname(stub));
  await writeFile(
    stub,
    '#!/bin/sh\n[ "$5" = --outdir ] || exit 2\nprintf "%s\\n" "// fixture Hono" > "$6/worker.js"\n',
    {
      mode: 0o700,
    },
  );

  const context = { sourceSha, runId: identity.runId, runAttempt: identity.runAttempt };
  const installed = { assets: join(repo, "installed") };
  const assetIdentity = {
    files: Object.fromEntries(
      Object.entries(kitModules).map(([path, body]) => [`cloudflare/${path}`, sha256(body)]),
    ),
  };
  const fixtureInputs = await sourceInputs(repo);
  const packager = new URL("./kit-cutover-package.mjs", import.meta.url).href;
  const runPackage = (packet, output, summary) =>
    spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        "const { packageCutover } = await import(process.argv[1]); await packageCutover(...JSON.parse(process.argv[2]));",
        packager,
        JSON.stringify([packet, repo, installed, assetIdentity, context]),
      ],
      {
        encoding: "utf8",
        env: { RUNNER_TEMP: scratch, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary },
        timeout: 10_000,
      },
    );
  const verifyWrittenPacket = async (packet) => {
    const manifestDigest = sha256(await readFile(join(packet, "manifest.json")));
    await verifyPackage(packet, { ...context, digest: manifestDigest }, fixtureInputs);
    return manifestDigest;
  };

  await t.test(
    "summary write failure leaves the output unchanged and the packet verifiable",
    async () => {
      const packet = join(scratch, "failed-packet");
      const output = join(scratch, "failed-output");
      const summary = join(scratch, "failed-summary");
      await writeFile(output, "existing=value\n");
      await mkdir(summary);

      const result = runPackage(packet, output, summary);
      assert.ifError(result.error);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /EISDIR/);
      assert.ok(result.stderr.includes(summary));
      await verifyWrittenPacket(packet);
      assert.equal(await readFile(output, "utf8"), "existing=value\n");
    },
  );

  await t.test("successful publication appends the exact manifest digest", async () => {
    const packet = join(scratch, "successful-packet");
    const output = join(scratch, "successful-output");
    const summary = join(scratch, "successful-summary");
    await writeFile(output, "existing=value\n");
    await writeFile(summary, "Existing summary\n");

    const result = runPackage(packet, output, summary);
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    const manifestDigest = await verifyWrittenPacket(packet);
    assert.equal(await readFile(output, "utf8"), `existing=value\ndigest=${manifestDigest}\n`);
    assert.equal(
      await readFile(summary, "utf8"),
      `Existing summary\nCutover packet manifest SHA-256: \`${manifestDigest}\`\n`,
    );
  });
});

test("cutover packaging cleans only its own incomplete packet", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "cutover-packet-cleanup-test-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const repo = join(scratch, "repo");
  const wrangler = { version: "1.2.3" };
  const name = "two-web-next-production";
  const assets = join(scratch, "installed");
  const publicAssets = join(repo, "public");
  const stub = "node_modules/.bin/wrangler";
  const files = {
    "wrangler.jsonc": JSON.stringify({
      assets: { run_worker_first: true },
      env: { production: { name, main: "src/worker.ts" } },
    }),
    "web/wrangler.production.jsonc": JSON.stringify({
      name,
      main: ".svelte-kit/cloudflare/_worker.js",
      assets: { directory: ".svelte-kit/cloudflare", run_worker_first: true },
      vars: Object.fromEntries(KIT_ROUTE_FLAGS.map((flag) => [flag, "false"])),
      triggers: { crons: [] },
      workers_dev: false,
      preview_urls: false,
    }),
    "drizzle/meta/_journal.json": JSON.stringify({ entries: [] }),
    "package-lock.json": JSON.stringify({ packages: { "node_modules/wrangler": wrangler } }),
    "node_modules/wrangler/package.json": JSON.stringify(wrangler),
    [stub]:
      '#!/bin/sh\n[ "$5" = --outdir ] || exit 2\nprintf "// synthetic Hono\\n" > "$6/worker.js"\n',
  };
  for (const [name, bytes] of Object.entries(files)) {
    const path = join(repo, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes, { mode: name === stub ? 0o700 : 0o600 });
  }
  await mkdir(assets);
  await writeFile(join(assets, "_worker.js"), "// synthetic facade");
  await writeFile(join(assets, "kit-adapter.js"), "// synthetic Kit adapter");
  const assetIdentity = {
    files: Object.fromEntries(
      Object.entries(await inventory(assets)).map(([name, hash]) => [`cloudflare/${name}`, hash]),
    ),
  };
  const context = { sourceSha, runId: identity.runId, runAttempt: identity.runAttempt };
  for (const [key, value] of Object.entries({
    RUNNER_TEMP: scratch,
    GITHUB_OUTPUT: join(scratch, "output"),
    GITHUB_STEP_SUMMARY: join(scratch, "summary"),
  })) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    process.env[key] = value;
  }
  const pack = (packet) => packageCutover(packet, repo, { assets }, assetIdentity, context);

  await t.test("removes the incomplete packet and preserves the original failure", async () => {
    const packet = join(scratch, "incomplete");
    await assert.rejects(pack(packet), { code: "ENOENT", path: publicAssets, syscall: "lstat" });
    await assert.rejects(lstat(packet), { code: "ENOENT" });
  });

  await t.test("reports the packaging and cleanup errors when removal fails", async (t) => {
    const { default: fsPromises } = await import("node:fs/promises");
    const { syncBuiltinESMExports } = await import("node:module");
    const packet = join(scratch, "cleanup-failure");
    const cleanupError = Object.assign(new Error("synthetic packet removal refusal"), {
      code: "EACCES",
      path: packet,
    });
    const remove = fsPromises.rm;
    const mockedRemove = t.mock.method(fsPromises, "rm", async (path, options) => {
      if (path === packet) throw cleanupError;
      return remove(path, options);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(pack(packet), (error) => {
        assert.ok(error instanceof AggregateError);
        assert.equal(error.errors.length, 2);
        const [original, cleanup] = error.errors;
        assert.equal(original.code, "ENOENT");
        assert.equal(original.path, publicAssets);
        assert.equal(original.syscall, "lstat");
        assert.equal(cleanup, cleanupError);
        return true;
      });
    } finally {
      mockedRemove.mock.restore();
      syncBuiltinESMExports();
    }
  });

  await t.test("removes the packet after manifest verification refuses empty assets", async () => {
    const packet = join(scratch, "manifest-refusal");
    await mkdir(publicAssets);
    await assert.rejects(pack(packet), /missing Worker assets/);
    await assert.rejects(lstat(packet), { code: "ENOENT" });
    await rm(publicAssets, { recursive: true, force: true });
  });

  await t.test("keeps a verified packet and preserves it on admission failure", async () => {
    await mkdir(publicAssets);
    await writeFile(join(publicAssets, "fixture.txt"), "synthetic Hono asset");
    const packet = join(scratch, "complete");
    await pack(packet);
    const manifestDigest = sha256(await readFile(join(packet, "manifest.json")));
    const pin = { ...context, digest: manifestDigest };
    const fixtureInputs = await sourceInputs(repo);
    await verifyPackage(packet, pin, fixtureInputs);

    await assert.rejects(pack(packet), { code: "EEXIST", path: packet, syscall: "mkdir" });
    await verifyPackage(packet, pin, fixtureInputs);
  });
});

test("cutover ledger requires the canonical pre-1033 journal", async (t) => {
  const timestamps = ledgerJournal.map(({ when }) => when);
  assert.deepEqual(ledgerPrefixes(ledgerJournal), {
    1033: timestamps.slice(0, 34),
    1037: timestamps.slice(0, 38),
  });
  const catalog = ledgerPrefixes(ledgerJournal, "catalog");
  assert.deepEqual(catalog, { 1061: timestamps });
  assert.deepEqual(ledgerPrefixes(ledgerJournal.slice(0, -1), "catalog"), {
    1060: timestamps.slice(0, -1),
  });
  assert.deepEqual(ledgerPrefixes(ledgerJournal.slice(0, -2), "catalog"), {
    1059: timestamps.slice(0, -2),
  });
  const withGenresIndex = inputs.journal.slice(
    0,
    inputs.journal.findIndex(({ tag }) => tag === "1056_games-published-genres-index") + 1,
  );
  assert.deepEqual(ledgerPrefixes(withGenresIndex, "catalog"), {
    1056: withGenresIndex.map(({ when }) => when),
  });
  assert.deepEqual(ledgerPrefixes(withGenresIndex), ledgerPrefixes(ledgerJournal));
  const ready = { db: "ok", pending_migrations: 0, migration_ledger: timestamps };
  assert.equal(verifyReady(200, ready, catalog), "1061");
  assert.throws(
    () => verifyReady(200, { ...ready, migration_ledger: timestamps.slice(0, -1) }, catalog),
    /1061/,
  );
  for (const [mode, lastTag] of [
    ["reissue", "1038_announcement-send-claims"],
    ["auth-refresh", "1039_profile-leaderboard-sync"],
  ]) {
    const prior = ledgerJournal.slice(0, ledgerJournal.findIndex(({ tag }) => tag === lastTag) + 1);
    assert.deepEqual(ledgerPrefixes(prior, mode), ledgerPrefixes(ledgerJournal));
    assert.throws(() => ledgerPrefixes(prior), /approved cutover window/);
  }
  const last = ledgerJournal.at(-1);
  assert.throws(
    () => ledgerPrefixes([...ledgerJournal, { ...last, tag: "1062_later", when: last.when + 1 }]),
    /approved cutover window/,
  );
  const unorderedTail = structuredClone(ledgerJournal);
  unorderedTail.at(-1).when = unorderedTail.at(-2).when;
  assert.throws(() => ledgerPrefixes(unorderedTail), /invalid canonical ledger timestamps/);

  const [first, second] = ledgerJournal.slice(2, 4);
  for (const [label, replacement] of [
    ["malformed tag", [first, { ...second, tag: "1001_bad/tag" }]],
    ["missing tag", [first, { ...second, tag: undefined }]],
    ["duplicate tag", [first, { ...second, tag: first.tag }]],
    ["duplicate migration number", [first, { ...second, tag: "1000_other" }]],
    ["unexpected historical tag", [first, { ...second, tag: "1001_other" }]],
    ["missing historical entry", [first]],
    [
      "out-of-order tags",
      [
        { ...first, tag: second.tag },
        { ...second, tag: first.tag },
      ],
    ],
    ["changed historical timestamp in order", [first, { ...second, when: second.when + 1 }]],
  ]) {
    await t.test(label, () => {
      const journal = [...ledgerJournal.slice(0, 2), ...replacement, ...ledgerJournal.slice(4)];
      assert.throws(() => ledgerPrefixes(journal), /noncanonical cutover migration journal/);
    });
  }
  await t.test("changed cutover timestamp in order", () => {
    const journal = structuredClone(ledgerJournal);
    journal.at(-5).when += 1;
    assert.throws(() => ledgerPrefixes(journal), /noncanonical cutover migration journal/);
  });
});

test("cutover ledger admits exactly 1033 or 1037 and exact version readiness", () => {
  const prefixes = ledgerPrefixes(ledgerJournal);
  const body = {
    db: "ok",
    pending_migrations: 0,
    migration_ledger: prefixes["1033"],
    revision: { version_id: hono, commit: sourceSha },
  };
  const expected = { version: hono, commit: sourceSha };
  for (const [state, rows] of Object.entries(prefixes)) {
    assert.equal(verifyReady(200, { ...body, migration_ledger: rows }, prefixes, expected), state);
  }
  assert.throws(() => verifyReady(503, body, prefixes, expected), /readiness/);
  assert.throws(() => verifyReady(200, { ...body, pending_migrations: 1 }, prefixes), /readiness/);
  assert.throws(() => verifyReady(200, body, prefixes, { version: kit }), /version or commit/);
  assert.throws(
    () => verifyReady(200, body, prefixes, { ...expected, commit: "c".repeat(40) }),
    /version or commit/,
  );
  assert.throws(() => verifyReady(200, body, prefixes, { ...expected, state: "1037" }), /state/);
  for (const rows of [
    prefixes["1037"].slice(0, -1),
    [...prefixes["1033"], prefixes["1037"].at(-1)],
    [...prefixes["1037"], ledgerJournal.at(-1).when],
    [...prefixes["1033"], prefixes["1033"].at(-1)],
    prefixes["1033"].map(String),
  ]) {
    assert.throws(
      () => verifyReady(200, { ...body, migration_ledger: rows }, prefixes),
      /canonical/,
    );
  }
});

test("cutover readiness bounds deferred migrations on the canonical 1033 ledger", () => {
  const prefixes = ledgerPrefixes(ledgerJournal);
  const body = {
    db: "ok",
    pending_migrations: 5,
    migration_ledger: prefixes["1033"],
    revision: { version_id: kit, commit: sourceSha },
  };
  const expected = { version: kit, commit: sourceSha, state: "1033" };
  const deferred = { ...expected, allowDeferred: true };

  assert.equal(verifyReady(503, body, prefixes, deferred), "1033");
  assert.throws(
    () => verifyReady(503, { ...body, pending_migrations: 6 }, prefixes, deferred),
    /unexpected deferred migration count/,
  );
  assert.throws(() => verifyReady(503, body, prefixes, expected), /readiness/);
});

const emberUndoVersion = {
  id: kit,
  annotations: {
    "workers/tag": `${sourceSha}-99-1`,
    "workers/message": `two-web-cutover-kit:${undoDigest}`,
  },
};

test("failed Hono dry run removes build scratch without publishing a packet digest", async (t) => {
  const fixture = await mkdtemp(join(tmpdir(), "cutover-hono-dry-run-test-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));

  const repo = join(fixture, "repo");
  const assets = join(fixture, "installed/cloudflare");
  const runnerTemp = join(fixture, "runner");
  const packet = join(fixture, "packet");
  const output = join(fixture, "github-output");
  const summary = join(fixture, "github-summary");
  const siblingEvidence = join(runnerTemp, "hono-cutover-build-neighbor/evidence.txt");
  const name = "two-web-next-production";
  const wrangler = { version: "1.2.3" };
  const workerFirst = { run_worker_first: true };
  const sourceFiles = {
    "wrangler.jsonc": { assets: workerFirst, env: { production: { name, main: "src/worker.ts" } } },
    "web/wrangler.production.jsonc": {
      name,
      main: ".svelte-kit/cloudflare/_worker.js",
      vars: Object.fromEntries(KIT_ROUTE_FLAGS.map((flag) => [flag, "false"])),
      triggers: { crons: [] },
      workers_dev: false,
      preview_urls: false,
      assets: { ...workerFirst, directory: ".svelte-kit/cloudflare" },
    },
    "drizzle/meta/_journal.json": { entries: [] },
    "package-lock.json": { packages: { "node_modules/wrangler": wrangler } },
    "node_modules/wrangler/package.json": wrangler,
  };
  for (const [file, data] of Object.entries(sourceFiles)) {
    const path = join(repo, file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(data));
  }
  for (const [file, bytes] of [
    [join(repo, "public/fixture.txt"), "synthetic Hono asset"],
    [join(assets, "_worker.js"), "synthetic Kit facade"],
    [join(assets, "kit-adapter.js"), "synthetic Kit adapter"],
    [siblingEvidence, "neighboring scratch evidence"],
    [output, "existing_output=fixture\n"],
    [summary, "Existing fixture summary\n"],
  ]) {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes);
  }
  const stub = join(repo, "node_modules/.bin/wrangler");
  await mkdir(dirname(stub));
  await writeFile(
    stub,
    `#!/bin/sh
set -eu
test "$1 $2 $3 $4 $5" = "deploy --dry-run --env production --outdir"
test "\${6%/*}" = "$RUNNER_TEMP"
case "\${6##*/}" in
  hono-cutover-build-*) ;;
  *) exit 2 ;;
esac
test -d "$6"
printf 'synthetic partial Hono bundle' > "$6/worker.js"
printf '%s' "$6" > "$RUNNER_TEMP/wrangler-outdir"
exit 31
`,
    { mode: 0o755 },
  );

  for (const [key, value] of Object.entries({
    RUNNER_TEMP: runnerTemp,
    GITHUB_OUTPUT: output,
    GITHUB_STEP_SUMMARY: summary,
  })) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    process.env[key] = value;
  }
  const kitFiles = await inventory(assets);
  const files = Object.fromEntries(
    Object.entries(kitFiles).map(([path, hash]) => [`cloudflare/${path}`, hash]),
  );
  const { runId, runAttempt } = identity;
  await assert.rejects(
    packageCutover(packet, repo, { assets }, { files }, { sourceSha, runId, runAttempt }),
    { status: 31 },
  );

  const scratch = await readFile(join(runnerTemp, "wrangler-outdir"), "utf8");
  assert.equal(dirname(scratch), runnerTemp);
  await assert.rejects(lstat(scratch), { code: "ENOENT" });
  assert.equal(await readFile(siblingEvidence, "utf8"), "neighboring scratch evidence");

  await assert.rejects(lstat(packet), { code: "ENOENT" });
  assert.equal(await readFile(join(repo, "public/fixture.txt"), "utf8"), "synthetic Hono asset");
  assert.deepEqual(await inventory(assets), kitFiles);
  assert.equal(await readFile(output, "utf8"), "existing_output=fixture\n");
  assert.equal(await readFile(summary, "utf8"), "Existing fixture summary\n");
});

test("protected Hono undo verifies the pinned Worker version metadata", () => {
  const pin = { ...identity, undo: hono };
  const version = {
    id: hono,
    annotations: {
      // Wrangler tags the version with the upload run and attempt.
      "workers/tag": `${sourceSha}-99-1`,
      "workers/message": `two-web-cutover-undo:${digest}`,
    },
  };
  verifyUndoVersion(version, pin);
  assert.throws(() => verifyUndoVersion(version, { ...pin, undo: kit }), /Hono undo artifact/);
  assert.throws(
    () => verifyUndoVersion(version, { ...pin, digest: "d".repeat(64) }),
    /Hono undo artifact/,
  );
  for (const [reason, tag] of [
    ["wrong source commit", `${"d".repeat(40)}-99-1`],
    ["invalid run attempt", `${sourceSha}-99-01`],
  ]) {
    const mismatched = { ...version, annotations: { ...version.annotations, "workers/tag": tag } };
    assert.throws(() => verifyUndoVersion(mismatched, pin), /Hono undo artifact/, reason);
  }
});

test("only undo preparation may admit confirmed deferred migrations", () => {
  const prefixes = { 1033: [1], 1037: [1, 2, 3, 4, 5] };
  const body = { db: "ok", pending_migrations: 1, migration_ledger: prefixes[1037] };
  assert.equal(verifyReady(503, body, prefixes, { allowDeferred: true }), "1037");
  assert.throws(() => verifyReady(503, body, prefixes), /readiness/);
  assert.throws(
    () => verifyReady(503, { ...body, pending_migrations: 2 }, prefixes, { allowDeferred: true }),
    /deferred/,
  );
});

test("ordinary promotion requires the full ledger for an Ember undo version", async (t) => {
  const version = { annotations: { "workers/message": `two-web-cutover-kit:${digest}` } };
  await assert.rejects(
    verifyOrdinaryLedger(version, async () => []),
    /full ledger/,
  );

  const { entries } = JSON.parse(
    readFileSync(new URL("../drizzle/meta/_journal.json", import.meta.url), "utf8"),
  );
  const ledger = entries.map(({ when }) => when);
  await assert.rejects(
    verifyOrdinaryLedger(emberUndoVersion, async () => ledger.slice(0, -1)),
    /full ledger/,
  );
  const readLedger = t.mock.fn(async () => ledger);
  await verifyOrdinaryLedger(emberUndoVersion, readLedger);
  assert.equal(readLedger.mock.callCount(), 1);

  await verifyOrdinaryLedger({}, () => assert.fail("ordinary rollback target must not probe"));
});

test("a newer main tip and a newer staging allocation have different effects on staging evidence", async () => {
  const successor = "d".repeat(40);
  const repository = preRollback.head_repository.full_name;
  const context = { repository, ref: "refs/heads/main", sha: successor };
  const ciRun = {
    ...preRollback,
    event: "push",
    path: ".github/workflows/ci.yml",
  };
  const trigger = { repository: { full_name: repository }, workflow_run: ciRun };
  assert.equal(
    deploymentTarget({
      ...context,
      eventName: "workflow_run",
      event: trigger,
      checkoutSha: sourceSha,
    }),
    sourceSha,
  );
  const deployRun = { ...ciRun, head_sha: successor, display_title: `deploy ${sourceSha}` };
  assert.equal(
    resolveStagingCandidate({
      ...context,
      eventName: "workflow_run",
      event: { workflow_run: deployRun },
    }),
    sourceSha,
  );
  assert.equal(resolveStagingCandidate({ ...context, eventName: "workflow_dispatch" }), successor);

  const run = { ...preRollback, id: 103, head_sha: successor };
  const floor = Date.parse(run.updated_at) + 30 * 60 * 1000;
  const sharedVersion = first.versions[0].version_id;
  const env = soakEnv({ accountId: "c".repeat(32), token: "synthetic-cloudflare-token" });
  let analyticsReads = 0;
  const fetchImpl = async (input, init) => {
    const url = String(input);
    if (url === `${STAGING_ORIGIN}/version`) {
      return Response.json({ sha: sourceSha, deployedAt: "2026-01-01T10:00:00.000Z" });
    }
    if (url === `${STAGING_ORIGIN}/up`) {
      return Response.json(
        { revision: { commit: sourceSha, version_id: sharedVersion } },
        { headers: { "x-two-origin": "two-web-next", "cache-control": "no-store" } },
      );
    }
    assert.equal(url, "https://api.cloudflare.com/client/v4/graphql");
    const { versionId, since, until } = JSON.parse(init.body).variables;
    assert.equal(versionId, sharedVersion);
    assert.equal(since, run.run_started_at);
    assert.equal(Date.parse(until), floor);
    analyticsReads += 1;
    const sample = {
      dimensions: { scriptVersion: sharedVersion },
      sum: { requests: 250, errors: 0 },
    };
    return Response.json({
      data: { viewer: { accounts: [{ workersInvocationsAdaptive: [sample] }] } },
    });
  };
  const sample = (nowMs, allocations) =>
    verifyAllocationSoak(env, {
      now: () => nowMs,
      fetchImpl: trustedReads({ fetchImpl }, { run, deployments: () => allocations }),
    });

  const replacement = {
    id: "66666666-6666-6666-6666-666666666666",
    created_on: new Date(floor - 1000).toISOString(),
    versions: [{ version_id: "88888888-8888-8888-8888-888888888888", percentage: 100 }],
  };
  await assert.rejects(sample(floor, [first, replacement]), /fresh E2E is required/);
  await assert.rejects(sample(floor - 1, [first]), /has not soaked 30 minutes/);
  assert.equal(analyticsReads, 0);

  const receipt = await sample(floor, [first]);
  assert.equal(receipt.sha, sourceSha);
  assert.equal(receipt.allocationId, first.id);
  assert.equal(receipt.e2e.runId, run.id);
  assert.deepEqual([receipt.sample.requests, receipt.sample.errors], [250, 0]);
  assert.equal(analyticsReads, 1);
});
