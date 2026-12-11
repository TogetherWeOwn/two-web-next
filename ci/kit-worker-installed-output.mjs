import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  copyFile,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { admitKitLockRoot } from "../web/scripts/kit-lock-admission.mjs";
import { withKitLock } from "../web/scripts/kit-lock.mjs";
import { bundleCutoverAdapter, minifyCutoverModule } from "./kit-cutover-adapter.mjs";

async function regularBuildPath(path) {
  const stat = await lstat(path);
  assert.ok(
    stat.isDirectory() || stat.isFile(),
    "built Kit output must not link outside the fixture",
  );
  return true;
}

// This tree has one producer and one consumer. The hosted fixture owns it
// until both Workers stop; nothing publishes or reuses it outside that job.
export async function prepareInstalledKitWorker(repo, { productionCutover = false } = {}) {
  const root = process.env.XFS_FIXTURE_ROOT;
  assert.ok(
    process.env.GITHUB_ACTIONS === "true" &&
      process.env.RUNNER_ENVIRONMENT === "github-hosted" &&
      root,
    "installed Kit output requires the hosted XFS fixture",
  );
  const admission = admitKitLockRoot(root);
  try {
    const { COMPANION_NAME, ENTRY_NAME, FACADE_MARKER, installWorkerFacade } = await import(
      "../web/scripts/install-worker-facade.mjs"
    );
    const checkout = await mkdtemp(join(root, "kit-runtime-"));
    const kitBuild = join(checkout, "web", ".svelte-kit");
    const stockBuild = join(repo, "web", ".svelte-kit");
    await mkdir(kitBuild, { recursive: true, mode: 0o700 });
    for (const name of ["cloudflare", "cloudflare-tmp", "output"]) {
      const source = join(stockBuild, name);
      const destination = join(kitBuild, name);
      assert.ok((await lstat(source)).isDirectory(), `missing Kit build directory ${name}`);
      // Copy children into a private directory; copying the directory itself
      // would either collide or inherit the stock directory's mode.
      await mkdir(destination, { mode: 0o700 });
      for (const entry of await readdir(source)) {
        await cp(join(source, entry), join(destination, entry), {
          recursive: true,
          force: false,
          errorOnExist: true,
          filter: regularBuildPath,
        });
      }
    }
    // Keep the same ESM package scopes and resolve against the job's locked
    // dependencies. These links are outside the generated tree and assets.
    for (const directory of ["", "web"]) {
      await copyFile(
        join(repo, directory, "package.json"),
        join(checkout, directory, "package.json"),
      );
      await symlink(
        join(repo, directory, "node_modules"),
        join(checkout, directory, "node_modules"),
      );
    }
    await symlink(join(repo, "web", "src"), join(checkout, "web", "src"));

    const assets = join(kitBuild, "cloudflare");
    const worker = join(assets, ENTRY_NAME);
    admission.recheck();
    const installed = await installWorkerFacade({ dir: assets, productionCutover });
    const adapter = await readFile(join(assets, COMPANION_NAME));
    const facade = await readFile(worker);
    const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
    assert.ok(adapter.equals(await readFile(join(stockBuild, "cloudflare", ENTRY_NAME))));
    assert.equal(hash(adapter), installed.adapterSha256);
    assert.equal(hash(facade), installed.facadeSha256);
    const marker = (digest) => `${FACADE_MARKER} companion=${COMPANION_NAME} sha256=${digest}\n`;
    assert.ok(facade.toString().startsWith(marker(installed.adapterSha256)));
    let facadeSha256 = installed.facadeSha256;
    if (productionCutover) {
      // Materialize the final upload bytes before parity reads or hashes them.
      facadeSha256 = await withKitLock(assets, async () => {
        const companion = join(assets, COMPANION_NAME);
        const stockMarker = marker(installed.adapterSha256);
        const bundled = await bundleCutoverAdapter(companion);
        const [adapterModule, facadeModule] = await Promise.all([
          minifyCutoverModule(bundled, COMPANION_NAME),
          minifyCutoverModule(facade.toString().slice(stockMarker.length), ENTRY_NAME),
        ]);
        const facadeEntry = marker(hash(adapterModule)) + facadeModule;
        await writeFile(companion, adapterModule);
        await writeFile(worker, facadeEntry);
        return hash(facadeEntry);
      });
    }
    assert.ok((await lstat(join(assets, "favicon.ico"))).isFile(), "missing installed Kit assets");
    admission.recheck();
    console.log(`PASS admitted XFS Kit facade (sha256 ${facadeSha256})`);
    return { worker, assets };
  } finally {
    admission.close();
  }
}
