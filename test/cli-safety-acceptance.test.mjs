import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SMOKE = join(repoRoot, "bin/smoke.mjs");
const GATE = join(repoRoot, "ci/production-deploy-gate.mjs");
const REFUSED_BASE = "http://127.0.0.1:9/";

function run(script, args, { env = {}, cwd } = {}) {
  const dir = cwd ?? mkdtempSync(join(tmpdir(), "cli-safety-"));
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: dir,
    env: { PATH: process.env.PATH, ...env },
    encoding: "utf8",
  });
  return { ...result, cwd: dir };
}

function expectHelp(result) {
  expect(result.status).toBe(0);
  expect(result.stdout).toMatch(/usage/i);
  expect(result.stderr).toBe("");
  expect(readdirSync(result.cwd)).toEqual([]);
}

function expectUsageError(result, { not = [] } = {}) {
  expect(result.status).toBe(2);
  expect(result.stderr).toMatch(/usage/i);
  expect(result.stdout).toBe("");
  for (const prose of not) expect(result.stderr).not.toContain(prose);
}

describe("bin/smoke.mjs", () => {
  it("--help exits 0 with usage on stdout and zero side effects", () => {
    expectHelp(run(SMOKE, ["--help"]));
  });

  it("unknown flag exits 2 with usage (pin)", () => {
    expectUsageError(run(SMOKE, [REFUSED_BASE, "--bogus"]));
  });

  it("missing base url exits 2 with usage (pin)", () => {
    expectUsageError(run(SMOKE, []));
  });

  it("bare --ledger without a path exits 2", () => {
    expectUsageError(run(SMOKE, [REFUSED_BASE, "--ledger"]));
  });
});

describe("ci/production-deploy-gate.mjs", () => {
  it("--help exits 0 with usage and zero side effects", () => {
    const cwd = mkdtempSync(join(tmpdir(), "cli-safety-"));
    const output = join(cwd, "github-output");
    const result = run(GATE, ["--help"], { cwd, env: { GITHUB_OUTPUT: output } });
    expectHelp(result);
    expect(existsSync(output)).toBe(false);
  });

  it("unknown --flag exits 2 with usage instead of running the gate", () => {
    const result = run(GATE, ["--bogus"]);
    expectUsageError(result, { not: ["::error::"] });
    expect(result.stderr).not.toMatch(/deployment disabled/);
  });

  it("near-miss flag typo exits 2 with usage", () => {
    const result = run(GATE, ["--check-migration"]);
    expectUsageError(result, { not: ["::error::"] });
    expect(result.stderr).not.toMatch(/deployment disabled/);
  });

  it("bare invocation still enters the gate (pin)", () => {
    const result = run(GATE, [], {
      env: {
        PRODUCTION_DEPLOY_ENABLED: "",
        GITHUB_EVENT_NAME: "workflow_dispatch",
        GITHUB_REF: "refs/heads/main",
      },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/deployment disabled/);
  });
});

let cachedVerdictModes;
function supportedVerdictModes() {
  cachedVerdictModes ??= (() => {
    const modes = [];
    if (run(SMOKE, [REFUSED_BASE, "--json"]).status !== 2) modes.push("json");
    const dir = mkdtempSync(join(tmpdir(), "cli-safety-"));
    if (run(SMOKE, [REFUSED_BASE, "--ledger", join(dir, "smoke-ledger.json")]).status !== 2) {
      modes.push("ledger");
    }
    return modes;
  })();
  return cachedVerdictModes;
}

function verdictLines(stdout) {
  const verdicts = [];
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed.ok === "boolean") verdicts.push(parsed);
    } catch {}
  }
  return verdicts;
}

describe("smoke machine verdict", () => {
  it("smoke offers --json or --ledger", () => {
    expect(supportedVerdictModes().length).toBeGreaterThan(0);
  });

  it("--json verdict shape tracks the probe result", () => {
    expect(supportedVerdictModes()).toContain("json");
    const plain = run(SMOKE, [REFUSED_BASE]);
    const result = run(SMOKE, [REFUSED_BASE, "--json"]);
    expect(result.status).toBe(plain.status);
    expect(result.status).toBe(1);
    const [verdict] = verdictLines(result.stdout);
    expect(verdict?.ok).toBe(false);
    expect(verdict?.routes).toBeGreaterThan(0);
    expect(verdict?.failed).toBeGreaterThan(0);
  });

  it("--ledger verdict shape mirrors json-smoke", () => {
    expect(supportedVerdictModes()).toContain("ledger");
    const dir = mkdtempSync(join(tmpdir(), "cli-safety-"));
    const ledgerPath = join(dir, "smoke-ledger.json");
    const plain = run(SMOKE, [REFUSED_BASE]);
    const result = run(SMOKE, [REFUSED_BASE, "--ledger", ledgerPath]);
    expect(result.status).toBe(plain.status);
    expect(result.status).toBe(1);
    const ledger = JSON.parse(readFileSync(ledgerPath, "utf8"));
    expect(ledger.ledger).toMatch(/^smoke\//);
    expect(typeof ledger.origin).toBe("string");
    expect(Array.isArray(ledger.checks)).toBe(true);
    expect(ledger.checks.length).toBeGreaterThan(0);
    expect(ledger.summary.total).toBe(ledger.checks.length);
    expect(ledger.summary.failed).toBeGreaterThan(0);
  });

  it("unwritable --ledger keeps the probe result", () => {
    expect(supportedVerdictModes()).toContain("ledger");
    const dir = mkdtempSync(join(tmpdir(), "cli-safety-"));
    const result = run(SMOKE, [REFUSED_BASE, "--ledger", join(dir, "missing", "ledger.json")]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/ledger/i);
  });
});
