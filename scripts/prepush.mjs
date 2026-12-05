import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join, matchesGlob } from "node:path";
import { pathToFileURL } from "node:url";

const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 8 << 20 });
const main = "refs/remotes/origin/main";
const rootBin = "./node_modules/.bin/";
const ASSET_PATHS =
  /^(?:assets\/|public\/|vendor\/design-kit\/|ci\/(?:budgets\/|build-(?:leaf-css|events-css|ember-tokens)\.mjs))/;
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

// Contract tests that read these paths as text, not imports. Each entry is a
// repeat CI failure that a local run catches in seconds without a database.
const CONTRACT_TESTS = [
  [
    /^\.github\/workflows\//,
    [
      "test/ci-concurrency.test.ts",
      "test/workflow-runners.test.ts",
      "test/required-checks.test.ts",
    ],
  ],
  [/^(?:\.github\/workflows\/|ci\/change-scope\.sh$)/, ["test/change-scope.test.ts"]],
  [/^(?:src\/|tail\/|wrangler.*\.jsonc$|docs\/architecture)/, ["test/architecture-doc.test.ts"]],
  [/^src\/pages/, ["test/page-shells.test.ts"]],
  [/^(?:src\/kit-|web\/)/, ["test/kit-facade-compiler.test.ts"]],
  [ASSET_PATHS, ["test/leaf-css-build-time.test.ts", "test/leaf-css-drift.test.ts"]],
  [/^\.github\/(?:scripts\/gitleaks|workflows\/pr-gates)/, ["test/gitleaks-wiring.test.ts"]],
];
// The Kit payload contract maps every suite assertion to a stable check ID.
const KIT_PAYLOADS =
  /^(?:ci\/(?:kit-public-payloads\.json|check-kit-payloads\.mjs)|test\/kit-(?:no-member-data-contract|public-events-payload|root-layout-load|game-reviews-payload)\.test\.m?ts|src\/kit-|web\/src\/routes\/(?:.*\/)?\+(?:page\.server|layout\.server|server)\.[jt]s$)/;

// Biome formats YAML too: CI's `biome ci .` reads workflow files.
export const BIOME_FILES = /\.(?:[cm]?[jt]sx?|jsonc?|css|svelte|html|ya?ml)$/;

const isFile = (path) => existsSync(path) && statSync(path).isFile();

export function selectUnits(paths, exists = isFile) {
  const has = (pattern) => paths.some((path) => pattern.test(path));
  // Changed test files run as committed; database suites skip without DATABASE_URL.
  const changed = paths.filter((path) => /^test\/(?:[\w.-]+\/)*[\w.-]+\.test\.ts$/.test(path));
  const mapped = CONTRACT_TESTS.flatMap(([pattern, files]) => (has(pattern) ? files : []));
  return {
    units: [...new Set([...mapped, ...changed])].filter((file) => exists(file)).sort(),
    kitPayloads: has(KIT_PAYLOADS),
  };
}

function checkCode(base, head, scratch) {
  const paths = git("diff", "--name-only", "--no-renames", "-z", base, head, "--")
    .split("\0")
    .filter(Boolean);
  const has = (pattern) => paths.some((path) => pattern.test(path));
  const files = paths.filter((path) => BIOME_FILES.test(path) && existsSync(path));
  if (files.length)
    run(`${rootBin}biome`, "ci", "--error-on-warnings", "--no-errors-on-unmatched", "--", ...files);

  const worker = has(/^(?:src\/|tail\/|wrangler.*\.jsonc$)/);
  const kit = has(/^(?:web\/|src\/kit-)/);
  const assets = has(ASSET_PATHS);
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

  // These fixtures need neither a database nor a browser.
  const { units, kitPayloads } = selectUnits(paths);
  if (units.length) run("npm", "run", "test:unit", "--", ...units);
  if (kitPayloads) {
    // The payload suite bundles routes that import generated critical CSS.
    run("npm", "run", "generate:first-party");
    run("npm", "run", "check:kit-payloads");
  }
  if (has(/^(?:scripts\/(?:prepush|install-hooks)|\.githooks\/|ci\/install-hook-inventory)/)) {
    run(
      process.execPath,
      "--test",
      "--test-name-pattern=pre-push",
      "ci/install-hook-inventory.test.mjs",
    );
  }
}

function prepush() {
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
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) prepush();
