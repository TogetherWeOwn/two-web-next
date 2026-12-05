import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, matchesGlob } from "node:path";

const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 8 << 20 });
const main = "refs/remotes/origin/main";
const rootBin = "./node_modules/.bin/";
const env = {
  PATH: process.env.PATH,
  CI: "1",
  NO_COLOR: "1",
  npm_config_offline: "true",
  npm_config_ignore_scripts: "true",
};

function run(command, ...args) {
  console.log(`pre-push: ${command} ${args.join(" ")}`);
  execFileSync(command, args, { env, stdio: ["ignore", "inherit", "inherit"] });
}

function checkSize(base, head) {
  // Match the normal limits and exclusions of the org gate pinned by pr-size.yml.
  const extra = readFileSync(".github/workflows/pr-size.yml", "utf8").match(
    /exclude-extra: "([^"]*)"/,
  )?.[1];
  if (extra === undefined) throw new Error("PR size exclusions could not be read");
  const excluded = [
    ...extra.split(","),
    "**/{__snapshots__,dist,vendor,node_modules,fixtures,__fixtures__,testdata,test-data}/**",
  ];
  const excludedName =
    "{package-lock.json,npm-shrinkwrap.json,Gemfile.lock,go.sum,*.lock,*.min.js,*.min.css,*.map,*.snap}";
  const entries = git("diff", "--numstat", "-z", "--find-renames", base, head, "--").split("\0");
  let lines = 0;
  let files = 0;
  for (let i = 0; i < entries.length - 1; i++) {
    const [, additions, deletions, name] = entries[i].match(/^([^\t]+)\t([^\t]+)\t(.*)$/s);
    const path = name || entries[(i += 2)]; // Renames carry both paths; count the destination once.
    if (
      matchesGlob(basename(path), excludedName) ||
      excluded.some((glob) => matchesGlob(path, glob))
    )
      continue;
    lines += (Number(additions) || 0) + (Number(deletions) || 0);
    files++;
  }
  console.log(`pre-push: PR size ${lines}/400 lines and ${files}/20 files`);
  if (lines > 400 || files > 20) throw new Error("Split the branch diff to fit the PR size gate");
}

function scan(mainSha, head, scratch) {
  const repo = join(scratch, "objects-view");
  const config = join(scratch, "gitleaks.toml");
  const ignore = join(scratch, ".gitleaksignore");
  const policy = new Set(
    git("ls-tree", "--name-only", mainSha, "--", ".gitleaks.toml", ".gitleaksignore")
      .trim()
      .split("\n"),
  );
  writeFileSync(
    config,
    policy.has(".gitleaks.toml")
      ? git("show", `${mainSha}:.gitleaks.toml`)
      : "[extend]\nuseDefault = true\n",
  );
  writeFileSync(
    ignore,
    policy.has(".gitleaksignore") ? git("show", `${mainSha}:.gitleaksignore`) : "",
  );
  git("init", "--bare", "--quiet", repo);
  writeFileSync(
    join(repo, "objects/info/alternates"),
    `${git("rev-parse", "--path-format=absolute", "--git-path", "objects").trim()}\n`,
  );
  run(
    "gitleaks",
    "git",
    repo,
    "--no-banner",
    "--redact=100",
    "--ignore-gitleaks-allow",
    "--config",
    config,
    "--gitleaks-ignore-path",
    ignore,
    `--log-opts=--text --diff-merges=first-parent ${mainSha}..${head}`,
  );
}

function checkCode(base, head, scratch) {
  const paths = git("diff", "--name-only", "--no-renames", "-z", base, head, "--")
    .split("\0")
    .filter(Boolean);
  const has = (pattern) => paths.some((path) => pattern.test(path));
  const files = paths.filter(
    (path) => /\.(?:[cm]?[jt]sx?|jsonc?|css|svelte|html)$/.test(path) && existsSync(path),
  );
  if (files.length)
    run(`${rootBin}biome`, "ci", "--error-on-warnings", "--no-errors-on-unmatched", "--", ...files);

  const worker = has(/^(?:src\/|tail\/|wrangler.*\.jsonc$)/);
  const kit = has(/^(?:web\/|src\/kit-)/);
  const assets = has(
    /^(?:assets\/|public\/|vendor\/design-kit\/|ci\/(?:budgets\/|build-(?:leaf-css|events-css|ember-tokens)\.mjs))/,
  );
  const rootTypes =
    worker || has(/^(?:test\/|tier0\/|ci\/.*\.ts$|(?:package(?:-lock)?|tsconfig)\.json$)/);
  if ((rootTypes || kit) && !existsSync("web/node_modules/svelte/package.json")) {
    throw new Error("Install locked Kit dev dependencies with npm ci --prefix web --include=dev");
  }
  if (rootTypes) run("npm", "run", "typecheck");
  if (kit) run("npm", "--prefix", "web", "run", "check");
  if (has(/^e2e\/.*\.ts$/)) run("npm", "run", "e2e:typecheck");
  if (assets) {
    run("npm", "run", "build:assets:check");
    run("npm", "run", "budget");
  }
  if (worker)
    run(
      `${rootBin}esbuild`,
      "src/worker.ts",
      "--bundle",
      "--platform=node",
      "--format=esm",
      "--packages=external",
      `--outfile=${join(scratch, "worker.mjs")}`,
    );

  // These explicit fixtures need neither a database nor browser. Keep selection bounded.
  const units = Object.entries({
    "test/architecture-doc.test.ts": worker || has(/^docs\/architecture/),
    "test/page-shells.test.ts": has(/^src\/pages/),
    "test/kit-facade-compiler.test.ts": kit,
    "test/leaf-css-build-time.test.ts": assets,
    "test/leaf-css-drift.test.ts": assets,
    "test/gitleaks-wiring.test.ts": has(/^\.github\/(?:scripts\/gitleaks|workflows\/pr-gates)/),
  }).flatMap(([file, selected]) =>
    (selected || paths.includes(file)) && existsSync(file) ? [file] : [],
  );
  if (units.length) run("npm", "run", "test:unit", "--", ...units);
  if (has(/^(?:scripts\/(?:prepush|install-hooks)|\.githooks\/|ci\/install-hook-inventory)/)) {
    run(
      process.execPath,
      "--test",
      "--test-name-pattern=pre-push",
      "ci/install-hook-inventory.test.mjs",
    );
  }
}

try {
  const head = git("rev-parse", "HEAD").trim();
  if (process.argv[2] === "--push") {
    const updates = readFileSync(0, "utf8")
      .trim()
      .split("\n")
      .map((row) => row.split(" "));
    if (
      updates.some(
        ([, oid, ref]) => ref?.startsWith("refs/heads/") && !/^0+$/.test(oid) && oid !== head,
      )
    ) {
      throw new Error("Check out and push one branch tip at a time");
    }
  } else if (process.argv.length > 2) throw new Error("Usage: scripts/prepush");
  if (git("status", "--porcelain", "--untracked-files=no").trim()) {
    throw new Error("Commit or stash tracked changes so checks run against the pushed commit");
  }

  const mainSha = git("rev-parse", "--verify", main).trim();
  const base = git("merge-base", mainSha, head).trim();
  git("diff", "--check", base, head, "--");
  checkSize(base, head);
  const scratch = process.env.PREPUSH_SCRATCH;
  if (!scratch) throw new Error("Use scripts/prepush to run the gate");
  scan(mainSha, head, scratch);
  checkCode(base, head, scratch);
  console.log("pre-push: all selected checks passed");
} catch (error) {
  console.error(`pre-push: ${error.message}`);
  process.exitCode = 1;
}
