// Production Hono pilot plus the build-only inert Kit candidate; not a deployment receipt.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { builtinModules, createRequire } from "node:module";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const SCHEMA = "two.worker-bundle-inventory.v1";
const shaPattern = /^[0-9a-f]{40}$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const maxWranglerOutputBytes = 1024 * 1024;
const nativeExternals = new Set([
  ...builtinModules.map((name) => `node:${name.replace(/^node:/, "")}`),
  "cloudflare:sockets",
  "cloudflare:workers",
]);
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
export const sha256 = (value) => createHash("sha256").update(value).digest("hex");

function inside(root, path) {
  assert.equal(typeof path, "string", "path must be a string");
  assert.ok(path && !isAbsolute(path) && !path.includes("\\"), "non-relative path");
  assert.ok(
    !path.split("/").some((part) => !part || part === "." || part === ".."),
    "non-canonical path",
  );
  const full = resolve(root, path);
  const rel = relative(realpathSync(root), realpathSync(full));
  assert.ok(
    rel && !rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel),
    "path escapes root",
  );
  assert.ok(lstatSync(full).isFile(), "expected a regular file");
  return full;
}

function file(root, path) {
  const content = readFileSync(inside(root, path));
  return { path, bytes: content.length, sha256: sha256(content) };
}

function object(value, label) {
  assert.ok(value && typeof value === "object" && !Array.isArray(value), `invalid ${label}`);
  return value;
}

function identity(value) {
  assert.match(value.sourceSha, shaPattern, "source SHA required");
  assert.match(value.runId, /^[1-9][0-9]*$/, "run ID required");
  assert.match(value.runAttempt, /^[1-9][0-9]*$/, "run attempt required");
  assert.equal(value.target, "two-web-next-production");
  assert.equal(value.environment, "production");
  return value;
}

// Wrangler roots metafile paths at the config's directory. The Kit candidate
// builds from web/ with its own config; it is never uploaded or deployed.
export const PROFILES = {
  hono: { project: "", entry: "worker.js", config: "wrangler.jsonc" },
  kit: {
    project: "web",
    entry: "_worker.js",
    config: "web/wrangler.production.jsonc",
    assets: "web/.svelte-kit/cloudflare",
  },
};

function profileOf(name) {
  assert.ok(Object.hasOwn(PROFILES, name), `unknown bundle profile: ${name}`);
  return PROFILES[name];
}

// Every regular file under the asset directory, sorted; links fail closed.
function assetFiles(root, directory, prefix = "") {
  if (!prefix) {
    let parent = root;
    for (const part of directory.split("/")) {
      parent = resolve(parent, part);
      assert.ok(lstatSync(parent).isDirectory(), "expected a real asset directory");
    }
  }
  return readdirSync(resolve(root, directory, prefix), { withFileTypes: true })
    .map((entry) => `${prefix}${entry.name}`)
    .sort((a, b) => a.localeCompare(b))
    .flatMap((path) =>
      lstatSync(resolve(root, directory, path)).isDirectory()
        ? assetFiles(root, directory, `${path}/`)
        : [{ ...file(root, `${directory}/${path}`), path }],
    );
}

export function packageRoot(path) {
  const parts = path.split("/");
  const at = parts.lastIndexOf("node_modules");
  if (at < 0) return null;
  const count = parts[at + 1]?.startsWith("@") ? 2 : 1;
  const name = parts.slice(at + 1, at + 1 + count).join("/");
  assert.match(name, /^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/, "invalid package path");
  return { name, root: parts.slice(0, at + 1 + count).join("/") };
}

export function createInventory(root, directory, context, profileName = "hono") {
  identity(context);
  const profile = profileOf(profileName);
  const { project, entry } = profile;
  const at = (path) => (project ? posix.normalize(`${project}/${path}`) : path);
  const outdir = project ? posix.relative(project, directory) : directory;
  assert.ok(at(outdir) === directory && !outdir.startsWith(".."), "outdir outside project");
  const build = resolve(root, directory);
  // Additional Wrangler modules are not necessarily represented by esbuild's
  // outputs. Fail closed rather than claiming an incomplete runtime inventory.
  const allowed = new Set([
    entry,
    `${entry}.map`,
    "README.md",
    "bundle-meta.json",
    "inventory.json",
    ...(profileName === "hono" ? ["upload.json", "deployed.json"] : []),
  ]);
  for (const name of readdirSync(build))
    assert.ok(allowed.has(name), `untracked bundle file: ${name}`);
  const metaFile = file(root, `${directory}/bundle-meta.json`);
  const meta = JSON.parse(readFileSync(inside(root, metaFile.path), "utf8"));
  object(meta.inputs, "metafile inputs");
  object(meta.outputs, "metafile outputs");
  assert.ok(Object.keys(meta.inputs).length > 0, "empty metafile inputs");
  assert.deepEqual(
    Object.keys(meta.outputs).map(at).sort(),
    [`${directory}/${entry}`, `${directory}/${entry}.map`].sort(),
    "unsupported output set",
  );
  const packages = new Map();
  const contributions = new Map();
  const externals = new Set();
  const outputs = Object.entries(meta.outputs)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, output]) => {
      const path = at(key);
      object(output, "output");
      object(output.inputs, "output inputs");
      assert.ok(Array.isArray(output.imports), "output imports missing");
      for (const imported of output.imports) {
        assert.equal(imported.external, true, "untracked internal output import");
        assert.equal(typeof imported.path, "string");
        externals.add(imported.path);
      }
      for (const [input, contribution] of Object.entries(output.inputs)) {
        assert.ok(Object.hasOwn(meta.inputs, input), "output references an unknown input");
        assert.ok(
          Number.isSafeInteger(contribution.bytesInOutput) && contribution.bytesInOutput >= 0,
          "invalid contribution",
        );
        const source = at(input);
        contributions.set(source, (contributions.get(source) ?? 0) + contribution.bytesInOutput);
      }
      const record = file(root, path);
      assert.equal(record.bytes, output.bytes, "stale metafile output size");
      return { ...record, path: path.slice(directory.length + 1) };
    });
  const inputs = Object.entries(meta.inputs)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, input]) => {
      const path = at(key);
      const record = file(root, path);
      assert.equal(record.bytes, input.bytes, "stale metafile input size");
      const pkg = packageRoot(path);
      if (pkg && !packages.has(pkg.root)) {
        const manifest = file(root, `${pkg.root}/package.json`);
        const data = JSON.parse(readFileSync(inside(root, manifest.path), "utf8"));
        assert.equal(data.name, pkg.name, "package identity mismatch");
        assert.ok(
          typeof data.version === "string" && data.version.length > 0,
          "package version missing",
        );
        packages.set(pkg.root, { name: pkg.name, version: data.version, manifest });
      }
      return {
        ...record,
        packageRoot: pkg?.root ?? null,
        bytesInOutput: contributions.get(path) ?? 0,
      };
    });
  const unknownExternals = [...externals].filter((name) => !nativeExternals.has(name)).sort();
  const wranglerManifest = inside(root, at("node_modules/wrangler/package.json"));
  const wrangler = JSON.parse(readFileSync(wranglerManifest, "utf8"));
  const requireWrangler = createRequire(wranglerManifest);
  const esbuild = requireWrangler("esbuild/package.json");
  assert.equal(
    esbuild.version,
    wrangler.dependencies.esbuild,
    "unexpected Wrangler esbuild version",
  );
  return {
    schema: SCHEMA,
    evidence: "build-only",
    ...(project ? { candidate: "inert-kit" } : {}),
    ...context,
    tools: { node: process.versions.node, wrangler: wrangler.version, esbuild: esbuild.version },
    build: {
      command: project
        ? `wrangler deploy --dry-run --config ${posix.relative(project, profile.config)} --outdir ${outdir} --metafile ${outdir}/bundle-meta.json`
        : `wrangler deploy --dry-run --env production --outdir ${directory} --metafile ${directory}/bundle-meta.json`,
      config: file(root, profile.config),
      lockfile: file(root, "package-lock.json"),
      ...(project ? { projectLockfile: file(root, at("package-lock.json")) } : {}),
    },
    metafile: { ...metaFile, path: "bundle-meta.json" },
    // v1 permits one runtime JS module; maps are archived evidence, not runtime.
    bundle: {
      algorithm: "sha256",
      sha256: outputs.find((item) => item.path === entry).sha256,
      entry,
    },
    ...(profile.assets
      ? { assets: { directory: profile.assets, files: assetFiles(root, profile.assets) } }
      : {}),
    outputs,
    inputs,
    packages: [...packages.values()].sort((a, b) => a.manifest.path.localeCompare(b.manifest.path)),
    externals: [...externals].sort(),
    // Wrangler cannot enumerate packages already bundled into Kit's adapter output.
    absenceEligible: profileName === "hono" && unknownExternals.length === 0,
    unknownExternals,
  };
}

export function verifyInventory(root, directory, expected, profileName = "hono") {
  const raw = readFileSync(inside(root, `${directory}/inventory.json`), "utf8");
  const saved = JSON.parse(raw);
  assert.equal(saved.schema, SCHEMA, "unsupported inventory schema");
  identity(expected);
  const actual = createInventory(root, directory, expected, profileName);
  assert.deepEqual(saved, actual, "missing, stale or invalid bundle evidence");
  return { inventory: actual, inventorySha256: sha256(raw) };
}

// Only call after verifying the artifact and its expected identity. Presence is
// conservative: even entirely tree-shaken metafile inputs count as present.
export function packageFinding(inventory, name) {
  assert.equal(inventory.schema, SCHEMA);
  if (inventory.packages.some((pkg) => pkg.name === name)) return "present";
  return inventory.absenceEligible ? "absent-from-runtime-bundle" : "unknown";
}

export function readWranglerOutput(path) {
  assert.ok(typeof path === "string" && path.length > 0, "Wrangler output path required");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  let raw;
  try {
    const stat = fstatSync(fd);
    assert.ok(stat.isFile(), "Wrangler output must be a regular file");
    assert.ok(stat.size <= maxWranglerOutputBytes, "Wrangler output too large");
    // Read one extra byte to detect growth after fstat without buffering the whole file.
    const buffer = Buffer.alloc(maxWranglerOutputBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, null);
      if (count === 0) break;
      length += count;
    }
    assert.ok(length <= maxWranglerOutputBytes, "Wrangler output too large");
    raw = buffer.subarray(0, length);
  } finally {
    closeSync(fd);
  }
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(raw).trim();
  } catch {
    throw new SyntaxError("Wrangler output has invalid UTF-8");
  }
  assert.ok(text.length > 0, "Wrangler output empty");
  return text.split("\n").map((line) => {
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      throw new SyntaxError("Wrangler output has invalid JSON");
    }
    return object(record, "Wrangler output record");
  });
}

export function uploadedWorkerVersion(records, { target, environment }) {
  const uploads = records.filter((record) => record.type === "version-upload");
  assert.equal(uploads.length, 1, "expected exactly one native Wrangler version-upload record");
  const uploaded = uploads[0];
  assert.equal(uploaded.version, 1, "unknown Wrangler upload schema");
  assert.equal(uploaded.worker_name, target, "wrong uploaded Worker");
  assert.equal(uploaded.wrangler_environment, environment, "wrong uploaded environment");
  assert.match(uploaded.version_id, uuidPattern, "upload version ID missing");
  return uploaded.version_id;
}

export function uploadReceipt(verified, records) {
  const { inventory, inventorySha256 } = verified;
  return {
    schema: "two.worker-bundle-upload.v1",
    sourceSha: inventory.sourceSha,
    runId: inventory.runId,
    runAttempt: inventory.runAttempt,
    target: inventory.target,
    environment: inventory.environment,
    inventorySha256,
    bundleSha256: inventory.bundle.sha256,
    versionId: uploadedWorkerVersion(records, inventory),
  };
}

export function deploymentReceipt(verified, upload, versionId) {
  assert.match(versionId, uuidPattern, "promoted version ID missing");
  const expected = uploadReceipt(verified, [
    {
      type: "version-upload",
      version: 1,
      worker_name: verified.inventory.target,
      wrangler_environment: verified.inventory.environment,
      version_id: versionId,
    },
  ]);
  assert.deepEqual(upload, expected, "promoted version does not match digest-bound upload");
  return {
    ...upload,
    schema: "two.worker-bundle-deployment.v1",
    evidence: "promoted-and-smoke-verified",
  };
}

function main() {
  const [command, directory = "dist-production", profileName = "hono"] = process.argv.slice(2);
  profileOf(profileName);
  assert.ok(
    profileName === "hono" || command === "create" || command === "verify",
    "the Kit candidate is build-only: create or verify",
  );
  const root = process.cwd();
  const context = identity({
    sourceSha: process.env.BUILD_SHA,
    runId: process.env.GITHUB_RUN_ID,
    runAttempt: process.env.GITHUB_RUN_ATTEMPT,
    target: "two-web-next-production",
    environment: "production",
  });
  if (command === "create") {
    writeFileSync(
      resolve(root, directory, "inventory.json"),
      json(createInventory(root, directory, context, profileName)),
      { flag: "wx" },
    );
  } else {
    const verified = verifyInventory(root, directory, context, profileName);
    if (command === "verify") {
      console.log(
        json({
          evidence: verified.inventory.evidence,
          sourceSha: verified.inventory.sourceSha,
          bundleSha256: verified.inventory.bundle.sha256,
          samples: {
            hono: packageFinding(verified.inventory, "hono"),
            vitest: packageFinding(verified.inventory, "vitest"),
          },
        }),
      );
    } else if (command === "uploaded") {
      const records = readWranglerOutput(process.env.WRANGLER_OUTPUT_FILE_PATH);
      writeFileSync(
        resolve(root, directory, "upload.json"),
        json(uploadReceipt(verified, records)),
        { flag: "wx" },
      );
    } else if (command === "deployed") {
      const upload = JSON.parse(readFileSync(inside(root, `${directory}/upload.json`), "utf8"));
      writeFileSync(
        resolve(root, directory, "deployed.json"),
        json(deploymentReceipt(verified, upload, process.env.PROMOTED_VERSION_ID)),
        { flag: "wx" },
      );
    } else {
      throw new Error(
        "usage: worker-bundle-evidence.mjs create|verify|uploaded|deployed [outdir] [hono|kit]",
      );
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
