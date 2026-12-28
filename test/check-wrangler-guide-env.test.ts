import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkMarkdownText,
  checkWranglerGuideEnv,
  discoverProtectedConfigs,
} from "../ci/check-wrangler-guide-env.mjs";

const repoRoot = resolve(import.meta.dirname, "..");
const scriptPath = resolve(repoRoot, "ci/check-wrangler-guide-env.mjs");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFiles(root: string, files: Record<string, string>) {
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = join(root, relPath);
    mkdirSync(dirname(absPath), { recursive: true });
    writeFileSync(absPath, content);
  }
}

function replaceOnce(text: string, target: string, replacement: string): string {
  const first = text.indexOf(target);
  expect(first, `missing target: ${target}`).toBeGreaterThanOrEqual(0);
  expect(text.indexOf(target, first + 1), `ambiguous target: ${target}`).toBe(-1);
  return text.slice(0, first) + replacement + text.slice(first + target.length);
}

function runCli(args: string[], cwd = repoRoot) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    cwd,
    encoding: "utf8",
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("wrangler guide env guard on repository docs", () => {
  it("passes cleanly on the repository and classifies protected configs", () => {
    const result = checkWranglerGuideEnv(repoRoot);
    expect(result.errors).toEqual([]);
    expect(result.filesChecked).toBeGreaterThan(0);
    expect(result.commandsChecked).toBeGreaterThan(0);
    expect(result.protectedConfigs).toContain("wrangler.jsonc");
    expect(result.protectedConfigs).toContain("wrangler.jobs.jsonc");
    expect(result.protectedConfigs).toContain("tail/wrangler.jsonc");
    expect(result.protectedConfigs).toContain("web/wrangler.staging.jsonc");
    expect(result.protectedConfigs).not.toContain("wrangler.local.jsonc");
    expect(result.protectedConfigs).not.toContain("e2e/wrangler.jsonc");
    expect(result.protectedConfigs).not.toContain("web/wrangler.jsonc");
    expect(result.protectedConfigs).not.toContain("edge/wrangler.deals.jsonc");
  });

  const configIndex = discoverProtectedConfigs(repoRoot);
  const mutationSites: Array<{
    name: string;
    file: string;
    target: string;
    replacement: string;
    expectedConfig: string;
  }> = [
    {
      name: "1. runbook-alerts Tail deploy (#3838)",
      file: "docs/runbook-alerts.md",
      target: '`npx wrangler deploy --config tail/wrangler.jsonc --env=""`',
      replacement: "`npx wrangler deploy --config tail/wrangler.jsonc`",
      expectedConfig: "tail/wrangler.jsonc",
    },
    {
      name: "2. runbook-alerts Tail secret put (#3838)",
      file: "docs/runbook-alerts.md",
      target:
        '`npx wrangler secret put OPS_ALERT_WEBHOOK_URL --config tail/wrangler.jsonc --env=""`',
      replacement: "`npx wrangler secret put OPS_ALERT_WEBHOOK_URL --config tail/wrangler.jsonc`",
      expectedConfig: "tail/wrangler.jsonc",
    },
    {
      name: "3. runbook staging triggers deploy fallback (#3838)",
      file: "docs/runbook.md",
      target: '`npx --no-install wrangler triggers deploy --env=""`',
      replacement: "`npx --no-install wrangler triggers deploy`",
      expectedConfig: "wrangler.jsonc",
    },
    {
      name: "4. config ALERT_STOP_SECRET staging web command (#3775)",
      file: "docs/config.md",
      target:
        '`wrangler secret put ALERT_STOP_SECRET --config web/wrangler.staging.jsonc --env=""`',
      replacement: "`wrangler secret put ALERT_STOP_SECRET --config web/wrangler.staging.jsonc`",
      expectedConfig: "web/wrangler.staging.jsonc",
    },
    {
      name: "5. config SESSION_SECRET staging web command (#3775)",
      file: "docs/config.md",
      target: '`wrangler secret put SESSION_SECRET --config web/wrangler.staging.jsonc --env=""`',
      replacement: "`wrangler secret put SESSION_SECRET --config web/wrangler.staging.jsonc`",
      expectedConfig: "web/wrangler.staging.jsonc",
    },
    {
      name: "6. config <NAME> staging web command (#3775)",
      file: "docs/config.md",
      target: '`wrangler secret put <NAME> --config web/wrangler.staging.jsonc --env=""`',
      replacement: "`wrangler secret put <NAME> --config web/wrangler.staging.jsonc`",
      expectedConfig: "web/wrangler.staging.jsonc",
    },
    {
      name: "7. jobs-handoff wrapped secret put (#3775)",
      file: "docs/jobs-handoff.md",
      target: '`wrangler secret put --config\nwrangler.jobs.jsonc --env=""`',
      replacement: "`wrangler secret put --config\nwrangler.jobs.jsonc`",
      expectedConfig: "wrangler.jobs.jsonc",
    },
    {
      name: "8. jobs-handoff staging web deploy (#3775)",
      file: "docs/jobs-handoff.md",
      target:
        'npx wrangler deploy --config web/wrangler.staging.jsonc --env="" --tag "$DEPLOY_SHA"',
      replacement: 'npx wrangler deploy --config web/wrangler.staging.jsonc --tag "$DEPLOY_SHA"',
      expectedConfig: "web/wrangler.staging.jsonc",
    },
    {
      name: "9. jobs-handoff staging jobs deploy (#3775)",
      file: "docs/jobs-handoff.md",
      target: 'npx wrangler deploy --config wrangler.jobs.jsonc --env="" --tag "$DEPLOY_SHA"',
      replacement: 'npx wrangler deploy --config wrangler.jobs.jsonc --tag "$DEPLOY_SHA"',
      expectedConfig: "wrangler.jobs.jsonc",
    },
    {
      name: "10. runbook-alerts staging web deploy (#3775)",
      file: "docs/runbook-alerts.md",
      target: '`npx wrangler deploy --config web/wrangler.staging.jsonc --env=""`',
      replacement: "`npx wrangler deploy --config web/wrangler.staging.jsonc`",
      expectedConfig: "web/wrangler.staging.jsonc",
    },
  ];

  it.each(mutationSites)(
    "catches removal at $name",
    ({ file, target, replacement, expectedConfig }) => {
      const original = readFileSync(resolve(repoRoot, file), "utf8");
      expect(checkMarkdownText(original, file, configIndex, repoRoot).errors).toEqual([]);

      const mutated = replaceOnce(original, target, replacement);
      const result = checkMarkdownText(mutated, file, configIndex, repoRoot);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).toContain(`${file}:`);
      expect(result.errors[0]).toContain(expectedConfig);
    },
  );

  it("catches the original bare staging web fragment at site 4", () => {
    const original = readFileSync(resolve(repoRoot, "docs/config.md"), "utf8");
    const mutated = replaceOnce(
      original,
      '`wrangler secret put ALERT_STOP_SECRET --config web/wrangler.staging.jsonc --env=""`',
      "`--config web/wrangler.staging.jsonc`",
    );
    const result = checkMarkdownText(mutated, "docs/config.md", configIndex, repoRoot);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("docs/config.md:");
    expect(result.errors[0]).toContain("web/wrangler.staging.jsonc");
  });
});

describe("wrangler guide env rule and parsing behavior", () => {
  it("flags a no-named-env config when CLOUDFLARE_ENV collides with another config even without root wrangler.jsonc", () => {
    const root = makeTempDir("wrangler-env-collision-");
    writeFiles(root, {
      "app/wrangler.staging.jsonc": JSON.stringify({ name: "sample-app" }),
      "app/wrangler.production.jsonc": JSON.stringify({ name: "sample-app-production" }),
      "app/wrangler.local.jsonc": JSON.stringify({ name: "sample-app-local" }),
      "docs/guide.md": [
        "Deploy staging: `npx wrangler deploy --config app/wrangler.staging.jsonc`.",
        "Deploy local: `npx wrangler deploy --config app/wrangler.local.jsonc`.",
      ].join("\n"),
    });

    const result = checkWranglerGuideEnv(root);
    expect(result.protectedConfigs).toEqual(["app/wrangler.staging.jsonc"]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("docs/guide.md:1:");
    expect(result.errors[0]).toContain("CLOUDFLARE_ENV=production selects sample-app-production");
  });

  it("does not let flags in prose, comments, quoted values, after --, or other commands satisfy --env", () => {
    const root = makeTempDir("wrangler-env-negative-");
    writeFiles(root, {
      "wrangler.jsonc": JSON.stringify({
        name: "demo",
        env: { production: { name: "demo-production" } },
      }),
      "docs/guide.md": [
        'Prose flag: run `wrangler secret put FOO --config wrangler.jsonc` plus `--env=""`.',
        'Two inline commands: `npx wrangler deploy --config wrangler.jsonc && echo --env=""`.',
        "Missing value before flag: `npx wrangler deploy --config wrangler.jsonc --env --tag sha`.",
        'Env var prefix only: `CLOUDFLARE_ENV="" npx wrangler deploy --config wrangler.jsonc`.',
        "```sh",
        'npx wrangler deploy --config wrangler.jsonc # --env=""',
        'npx wrangler deploy --config wrangler.jsonc --message "--env=production"',
        'npx wrangler deploy --config wrangler.jsonc -- --env=""',
        'npx wrangler deploy --config wrangler.jsonc; npx wrangler deploy --config wrangler.jsonc --env=""',
        'npx wrangler deploy --config wrangler.jsonc || echo --env=""',
        'npx wrangler deploy --config wrangler.jsonc | cat --env=""',
        "npx wrangler deploy --config wrangler.jsonc",
        '--env=""',
        "npx wrangler rollback abc123",
        "```",
      ].join("\n"),
    });

    const result = checkWranglerGuideEnv(root);
    expect(result.errors).toHaveLength(12);
    expect(result.errors.map((e) => e.split(":")[1])).toEqual([
      "1",
      "2",
      "3",
      "4",
      "6",
      "7",
      "8",
      "9",
      "10",
      "11",
      "12",
      "14",
    ]);
  });

  it("handles wrapped commands, substitutions, subshells, --cwd, -c, and wrapper prefixes", () => {
    const root = makeTempDir("wrangler-env-wrappers-");
    writeFiles(root, {
      "tail/wrangler.jsonc": JSON.stringify({
        name: "tail-app",
        env: { production: { name: "tail-app-production" } },
      }),
      "docs/guide.md": [
        "Wrapped `npx wrangler secret put --config\ntail/wrangler.jsonc`.",
        "```sh",
        "npx wrangler deploy \\",
        "  -c tail/wrangler.jsonc",
        "out=$(npx wrangler secret list --cwd tail)",
        "(env -u FOO nice -n 10 timeout -k 5 30 node_modules/.bin/wrangler deploy --config tail/wrangler.jsonc)",
        "```",
      ].join("\n"),
    });

    const result = checkWranglerGuideEnv(root);
    expect(result.errors).toHaveLength(4);
    expect(result.errors[0]).toContain("docs/guide.md:1:");
    expect(result.errors[1]).toContain("docs/guide.md:4:");
    expect(result.errors[2]).toContain("docs/guide.md:6:");
    expect(result.errors[3]).toContain("docs/guide.md:7:");
  });

  it("accepts valid --env and -e spellings and documented exemptions", () => {
    const root = makeTempDir("wrangler-env-valid-");
    writeFiles(root, {
      "wrangler.jsonc": JSON.stringify({
        name: "demo",
        env: { production: { name: "demo-production" } },
      }),
      "wrangler.local.jsonc": JSON.stringify({ name: "demo-local" }),
      "docs/guide.md": [
        "Prose mention: `wrangler deploy`, `wrangler secret put`, `wrangler triggers deploy`, `npx wrangler rollback`.",
        "```sh",
        'npx wrangler deploy --config wrangler.jsonc --env=""',
        "npx wrangler deploy --config wrangler.jsonc --env=''",
        "npx wrangler deploy --config wrangler.jsonc --env=",
        'npx wrangler deploy --config wrangler.jsonc --env ""',
        "npx wrangler deploy --config wrangler.jsonc --env production",
        'npx wrangler deploy --config wrangler.jsonc -e ""',
        "npx wrangler deploy --config wrangler.jsonc -e ''",
        "npx wrangler deploy --config wrangler.jsonc -e production",
        "npx wrangler deploy --config wrangler.jsonc -e=production",
        "npx wrangler deploy --config wrangler.jsonc --dry-run",
        "npx wrangler deploy --config wrangler.jsonc --dry-run=true",
        "npx wrangler deploy --config wrangler.jsonc --dry-run true",
        "npx wrangler deploy --config wrangler.jsonc --help",
        "npx wrangler deploy --config wrangler.local.jsonc",
        "npx wrangler rollback abc123 --name demo",
        'npx wrangler rollback abc123 --env=""',
        "npx wrangler deployments status --name demo --json",
        "npx wrangler versions view abc123 --name demo --json",
        "npx wrangler tail demo",
        "npx wrangler queues info demo-queue",
        "npx wrangler dev --local",
        'node_modules/.bin/wrangler deploy --config "$scratch/worker.json"',
        "# npx wrangler deploy --config wrangler.jsonc",
        "```",
      ].join("\n"),
    });

    const result = checkWranglerGuideEnv(root);
    expect(result.errors).toEqual([]);
  });

  it("supports CLI invocation from parent and child directories and exits 2 on bad args", () => {
    const root = makeTempDir("wrangler-env-cli-");
    writeFiles(root, {
      "wrangler.jsonc": JSON.stringify({
        name: "demo",
        env: { production: { name: "demo-production" } },
      }),
      "docs/ok.md": '`npx wrangler deploy --config wrangler.jsonc --env=""`\n',
      "docs/bad.md": "`npx wrangler deploy --config wrangler.jsonc`\n",
    });

    const okFromParent = runCli(["--root", root, join(root, "docs/ok.md")], dirname(root));
    expect(okFromParent.status).toBe(0);
    expect(okFromParent.stdout).toMatch(
      /^wrangler-guide-env: ok \(1 files, 1 commands, 1 protected configs\)/,
    );

    const badFromSubdir = runCli(["--root", root, join(root, "docs/bad.md")], join(root, "docs"));
    expect(badFromSubdir.status).toBe(1);
    expect(badFromSubdir.stderr).toMatch(/^wrangler-guide-env: docs\/bad\.md:1:/);

    const invalidArg = runCli(["--unknown-flag"]);
    expect(invalidArg.status).toBe(2);
    expect(invalidArg.stderr).toMatch(/^wrangler-guide-env: error:/);
  });

  it("enforces dry-run/help/version booleans that disable the exemption (finding 1)", () => {
    const root = makeTempDir("wrangler-env-booleans-");
    writeFiles(root, {
      "tail/wrangler.jsonc": JSON.stringify({
        name: "tail-app",
        env: { production: { name: "tail-app-production" } },
      }),
      "docs/guide.md": [
        "`npx wrangler deploy --config tail/wrangler.jsonc --dry-run false`",
        "`npx wrangler deploy --config tail/wrangler.jsonc --dry-run=false`",
        "`npx wrangler deploy --config tail/wrangler.jsonc --dry-run --no-dry-run`",
        "`npx wrangler deploy --config tail/wrangler.jsonc --help false`",
        "`npx wrangler deploy --config tail/wrangler.jsonc --version=false`",
        "`npx wrangler deploy --config tail/wrangler.jsonc --dry-run=true`",
        "`npx wrangler deploy --config tail/wrangler.jsonc --dry-run true`",
        "`npx wrangler deploy --config tail/wrangler.jsonc --dry-run`",
      ].join("\n"),
    });

    const result = checkWranglerGuideEnv(root);
    expect(result.errors).toHaveLength(5);
    expect(result.errors.map((e) => e.split(":")[1])).toEqual(["1", "2", "3", "4", "5"]);
  });

  it("tracks cd, pushd/popd, subshells, env -C, and pnpm --dir (finding 2)", () => {
    const root = makeTempDir("wrangler-env-cwd-");
    writeFiles(root, {
      "wrangler.jsonc": JSON.stringify({
        name: "demo",
        env: { production: { name: "demo-production" } },
      }),
      "web/wrangler.staging.jsonc": JSON.stringify({ name: "demo" }),
      "web/wrangler.local.jsonc": JSON.stringify({ name: "demo-local" }),
      "docs/guide.md": [
        "`cd web && npx wrangler secret put SESSION_SECRET --config wrangler.staging.jsonc`",
        "`(cd web && npx wrangler deploy --config wrangler.staging.jsonc)`",
        "`pushd web && npx wrangler deploy --config wrangler.staging.jsonc && popd`",
        "`env -C web npx wrangler deploy --config wrangler.staging.jsonc`",
        "`pnpm --dir web exec wrangler deploy --config wrangler.staging.jsonc`",
        '`cd web && npx wrangler secret put SESSION_SECRET --config wrangler.staging.jsonc --env=""`',
        "`(cd web) && npx wrangler deploy --config wrangler.local.jsonc`",
      ].join("\n"),
    });

    const result = checkWranglerGuideEnv(root);
    expect(result.errors).toHaveLength(5);
    expect(result.errors.map((e) => e.split(":")[1])).toEqual(["1", "2", "3", "4", "5"]);
    for (const err of result.errors) {
      expect(err).toContain("web/wrangler.staging.jsonc");
    }
  });

  it("searches ancestor directories for default wrangler config (finding 3)", () => {
    const root = makeTempDir("wrangler-env-ancestors-");
    writeFiles(root, {
      "wrangler.jsonc": JSON.stringify({
        name: "demo",
        env: { production: { name: "demo-production" } },
      }),
      "e2e/wrangler.jsonc": JSON.stringify({ name: "demo-e2e" }),
      "src/jobs/index.ts": "",
      "docs/guide.md": [
        "`npx wrangler triggers deploy --cwd src`",
        "`cd src && npx wrangler triggers deploy`",
        "`npx wrangler triggers deploy --cwd src/jobs`",
        "`npx wrangler deploy --cwd e2e`",
      ].join("\n"),
    });

    const result = checkWranglerGuideEnv(root);
    expect(result.errors).toHaveLength(3);
    expect(result.errors.map((e) => e.split(":")[1])).toEqual(["1", "2", "3"]);
    for (const err of result.errors) {
      expect(err).toContain("wrangler.jsonc");
    }
  });

  it("strips if, while, and until shell keywords before wrangler (finding 4)", () => {
    const root = makeTempDir("wrangler-env-keywords-");
    writeFiles(root, {
      "wrangler.jsonc": JSON.stringify({
        name: "demo",
        env: { production: { name: "demo-production" } },
      }),
      "tail/wrangler.jsonc": JSON.stringify({
        name: "tail-app",
        env: { production: { name: "tail-app-production" } },
      }),
      "docs/guide.md": [
        "`if ! npx --no-install wrangler triggers deploy; then echo failed; fi`",
        "`while npx wrangler deploy --config tail/wrangler.jsonc; do break; done`",
        "`until npx wrangler deploy --config tail/wrangler.jsonc; do break; done`",
        '`if ! npx --no-install wrangler triggers deploy --env=""; then echo failed; fi`',
      ].join("\n"),
    });

    const result = checkWranglerGuideEnv(root);
    expect(result.errors).toHaveLength(3);
    expect(result.errors.map((e) => e.split(":")[1])).toEqual(["1", "2", "3"]);
  });

  it("checks version-qualified and pnpm/yarn wrangler executables (finding 5)", () => {
    const root = makeTempDir("wrangler-env-versioned-");
    writeFiles(root, {
      "wrangler.jsonc": JSON.stringify({
        name: "demo",
        env: { production: { name: "demo-production" } },
      }),
      "tail/wrangler.jsonc": JSON.stringify({
        name: "tail-app",
        env: { production: { name: "tail-app-production" } },
      }),
      "web/wrangler.staging.jsonc": JSON.stringify({ name: "demo" }),
      "docs/guide.md": [
        "`npx wrangler@4.161.0 deploy --config tail/wrangler.jsonc`",
        "`npx wrangler@4 deploy --config web/wrangler.staging.jsonc`",
        "`pnpm dlx wrangler@4.161.0 deploy --config tail/wrangler.jsonc`",
        "`pnpm wrangler deploy --config tail/wrangler.jsonc`",
        "`yarn wrangler deploy --config tail/wrangler.jsonc`",
        '`npx wrangler@4.161.0 deploy --config tail/wrangler.jsonc --env=""`',
      ].join("\n"),
    });

    const result = checkWranglerGuideEnv(root);
    expect(result.errors).toHaveLength(5);
    expect(result.errors.map((e) => e.split(":")[1])).toEqual(["1", "2", "3", "4", "5"]);
  });

  it("requires --env for wrangler tail without a positional Worker name (finding 6)", () => {
    const root = makeTempDir("wrangler-env-tail-");
    writeFiles(root, {
      "wrangler.jsonc": JSON.stringify({
        name: "demo",
        env: { production: { name: "demo-production" } },
      }),
      "tail/wrangler.jsonc": JSON.stringify({
        name: "tail-app",
        env: { production: { name: "tail-app-production" } },
      }),
      "docs/guide.md": [
        "`npx wrangler tail --config tail/wrangler.jsonc --format json`",
        "`npx wrangler tail --format json`",
        "```sh",
        "npx wrangler tail --format json",
        "```",
        "`npx wrangler tail two-web-next-alerts --format json`",
        '`npx wrangler tail --config tail/wrangler.jsonc --env="" --format json`',
        "Bare prose mention: `wrangler tail`.",
      ].join("\n"),
    });

    const result = checkWranglerGuideEnv(root);
    expect(result.errors).toHaveLength(3);
    expect(result.errors.map((e) => e.split(":")[1])).toEqual(["1", "2", "4"]);
  });

  it("rejects invalid -e short forms rejected by Wrangler 4.161.0 (finding 7)", () => {
    const root = makeTempDir("wrangler-env-short-");
    writeFiles(root, {
      "wrangler.jsonc": JSON.stringify({
        name: "demo",
        env: { production: { name: "demo-production" } },
      }),
      "docs/guide.md": [
        "`npx wrangler deploy --config wrangler.jsonc -eproduction`",
        '`npx wrangler deploy --config wrangler.jsonc -e""`',
        "`npx wrangler deploy --config wrangler.jsonc -e=`",
        '`npx wrangler deploy --config wrangler.jsonc -e=""`',
      ].join("\n"),
    });

    const result = checkWranglerGuideEnv(root);
    expect(result.errors).toHaveLength(4);
    expect(result.errors.map((e) => e.split(":")[1])).toEqual(["1", "2", "3", "4"]);
  });
});
