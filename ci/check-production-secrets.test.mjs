import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import {
  REQUIRED_PRODUCTION_SECRETS,
  checkProductionSecrets,
  checkRollbackVersionSecrets,
  missingRequiredSecrets,
  parseSecretNames,
  parseVersionSecretNames,
} from "./check-production-secrets.mjs";

const allPresent = JSON.stringify([
  { name: "SESSION_SECRET" },
  { name: "DISCORD_CLIENT_SECRET" },
  { name: "DISCORD_BOT_TOKEN" },
]);

test("all required secrets present passes and returns the required names", () => {
  assert.deepEqual(checkProductionSecrets(allPresent), [...REQUIRED_PRODUCTION_SECRETS]);
});

test("one missing secret fails and names only the missing secret", () => {
  for (const missing of REQUIRED_PRODUCTION_SECRETS) {
    const stub = JSON.stringify(
      REQUIRED_PRODUCTION_SECRETS.filter((name) => name !== missing).map((name) => ({ name })),
    );
    assert.throws(
      () => checkProductionSecrets(stub),
      (error) => {
        assert.match(error.message, /Missing production Worker secret/);
        assert.ok(error.message.includes(missing), `error must name ${missing}`);
        for (const present of REQUIRED_PRODUCTION_SECRETS.filter((name) => name !== missing)) {
          assert.ok(
            !error.message.includes(present),
            `error must not echo present secret ${present}`,
          );
        }
        return true;
      },
    );
  }
});

test("empty listing fails closed naming every required secret", () => {
  assert.throws(
    () => checkProductionSecrets("[]"),
    (error) => {
      for (const name of REQUIRED_PRODUCTION_SECRETS) {
        assert.ok(error.message.includes(name), `error must name ${name}`);
      }
      return true;
    },
  );
});

for (const stub of [
  "",
  "not json",
  '{"name":"SESSION_SECRET"}',
  '"SESSION_SECRET"',
  "null",
  "[{}]",
  '[{"name":""}]',
  '[{"name":null}]',
  '[{"name":42}]',
  "[null]",
  '["SESSION_SECRET"]',
  `${allPresent} trailing`,
]) {
  test(`malformed wrangler output fails closed (${JSON.stringify(stub).slice(0, 60)})`, () => {
    assert.throws(() => checkProductionSecrets(stub), /Could not verify production Worker secrets/);
  });
}

test("extra fields that resemble values are ignored and never surface", () => {
  const stub = JSON.stringify([
    { name: "SESSION_SECRET", value: "fixture-fake-value-aaa" },
    { name: "DISCORD_CLIENT_SECRET", secret: "fixture-fake-value-bbb" },
    { name: "DISCORD_BOT_TOKEN", extra: { nested: "fixture-fake-value-ccc" } },
  ]);
  assert.deepEqual(checkProductionSecrets(stub), [...REQUIRED_PRODUCTION_SECRETS]);
  const names = parseSecretNames(stub);
  assert.equal(names.size, 3);
  const missing = missingRequiredSecrets(new Set(["SESSION_SECRET"]));
  assert.deepEqual(missing, ["DISCORD_CLIENT_SECRET", "DISCORD_BOT_TOKEN"]);
  assert.throws(
    () =>
      checkProductionSecrets(
        JSON.stringify([{ name: "SESSION_SECRET", value: "fixture-fake-value-aaa" }]),
      ),
    (error) => {
      assert.ok(
        !error.message.includes("fixture-fake-value"),
        "error must never echo value-like fields",
      );
      return true;
    },
  );
});

const versionAllPresent = JSON.stringify({
  id: "11111111-2222-4333-8444-555555555555",
  resources: {
    bindings: [
      { name: "SESSION_SECRET", type: "secret_text" },
      { name: "DISCORD_CLIENT_SECRET", type: "secret_text" },
      { name: "DISCORD_BOT_TOKEN", type: "secret_text" },
      { name: "DISCORD_GUILD_ID", type: "plain_text", text: "fixture-guild" },
    ],
  },
});

test("rollback target version with all required secret_text bindings passes", () => {
  assert.deepEqual(checkRollbackVersionSecrets(versionAllPresent), [
    ...REQUIRED_PRODUCTION_SECRETS,
  ]);
  const names = parseVersionSecretNames(versionAllPresent);
  assert.equal(names.size, 3);
  assert.ok(names.has("SESSION_SECRET"));
});

test("rollback target version missing a secret names only the missing secret", () => {
  for (const missing of REQUIRED_PRODUCTION_SECRETS) {
    const stub = JSON.stringify({
      id: "11111111-2222-4333-8444-555555555555",
      resources: {
        bindings: REQUIRED_PRODUCTION_SECRETS.filter((name) => name !== missing).map((name) => ({
          name,
          type: "secret_text",
        })),
      },
    });
    assert.throws(
      () => checkRollbackVersionSecrets(stub),
      (error) => {
        assert.match(error.message, /Rollback target version is missing/);
        assert.ok(error.message.includes(missing), `error must name ${missing}`);
        return true;
      },
    );
  }
});

for (const stub of [
  "",
  "not json",
  "[]",
  "{}",
  '{"resources":{}}',
  '{"resources":{"bindings":{}}}',
  '{"resources":{"bindings":[null]}}',
  '{"resources":{"bindings":[{}]}}',
  '{"resources":{"bindings":[{"name":"SESSION_SECRET"}]}}',
  '{"resources":{"bindings":[{"name":"","type":"secret_text"}]}}',
  '{"resources":{"bindings":[{"name":42,"type":"secret_text"}]}}',
  '{"resources":{"bindings":[{"type":"secret_text"}]}}',
]) {
  test(`malformed versions view output fails closed (${JSON.stringify(stub).slice(0, 60)})`, () => {
    assert.throws(
      () => checkRollbackVersionSecrets(stub),
      /Could not verify rollback target version secrets/,
    );
  });
}

test("non-secret bindings are ignored and value-like fields never surface", () => {
  const stub = JSON.stringify({
    id: "11111111-2222-4333-8444-555555555555",
    resources: {
      bindings: [
        { name: "SESSION_SECRET", type: "secret_text", value: "fixture-fake-aaa" },
        { name: "DISCORD_CLIENT_SECRET", type: "secret_text" },
        { name: "DISCORD_BOT_TOKEN", type: "secret_text" },
        { name: "DISCORD_GUILD_ID", type: "plain_text", text: "fixture-fake-bbb" },
        { name: "DB", type: "d1" },
      ],
    },
  });
  assert.deepEqual(checkRollbackVersionSecrets(stub), [...REQUIRED_PRODUCTION_SECRETS]);
  assert.throws(
    () =>
      checkRollbackVersionSecrets(
        JSON.stringify({
          id: "11111111-2222-4333-8444-555555555555",
          resources: {
            bindings: [{ name: "SESSION_SECRET", type: "secret_text" }],
          },
        }),
      ),
    (error) => {
      assert.ok(!error.message.includes("fixture-fake"), "error must never echo value-like fields");
      return true;
    },
  );
});

function cliWithStubbedWrangler(stubStdout, { exitCode = 0, stubStderr = "" } = {}) {
  const scratch = mkdtempSync(
    join(
      process.env.PAPERCLIP_RUN_SCRATCH_DIR ?? process.env.PAPERCLIP_SCRATCH_DIR ?? tmpdir(),
      "wrangler-stub-",
    ),
  );
  try {
    writeFileSync(
      join(scratch, "npx"),
      `#!${process.execPath}
import { writeSync } from "node:fs";
const expected = ["wrangler", "secret", "list", "--env", "production", "--format", "json"];
if (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(expected)) {
  console.error("unexpected wrangler invocation: " + process.argv.slice(2).join(" "));
  process.exit(2);
}
if (process.env.STUB_STDERR) writeSync(2, process.env.STUB_STDERR);
writeSync(1, process.env.STUB_STDOUT);
process.exit(Number(process.env.STUB_EXIT));
`,
      { mode: 0o700 },
    );
    const result = spawnSync(process.execPath, ["ci/check-production-secrets.mjs"], {
      encoding: "utf8",
      timeout: 30_000,
      env: {
        ...process.env,
        PATH: `${scratch}:${process.env.PATH}`,
        STUB_STDOUT: stubStdout,
        STUB_STDERR: stubStderr,
        STUB_EXIT: String(exitCode),
      },
    });
    assert.equal(result.error, undefined);
    return result;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

test("CLI passes with all secrets and prints names only, never wrangler output", () => {
  const result = cliWithStubbedWrangler(allPresent);
  assert.equal(result.status, 0);
  for (const name of REQUIRED_PRODUCTION_SECRETS) {
    assert.ok(result.stdout.includes(name), `stdout must list ${name}`);
  }
  assert.equal(result.stderr, "");
});

test("CLI fails closed on a missing secret and on wrangler failure without echoing output", () => {
  const missing = cliWithStubbedWrangler(JSON.stringify([{ name: "SESSION_SECRET" }]));
  assert.equal(missing.status, 1);
  assert.match(
    missing.stderr,
    /Missing production Worker secret.*DISCORD_CLIENT_SECRET.*DISCORD_BOT_TOKEN/,
  );
  assert.ok(
    !missing.stderr.includes("SESSION_SECRET") || missing.stderr.includes("Missing"),
    "stderr names only missing secrets",
  );
  assert.equal(missing.stdout, "");

  const failed = cliWithStubbedWrangler('{"error":"fixture denied"}', { exitCode: 1 });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /Could not verify production Worker secrets/);
  assert.ok(!failed.stderr.includes("fixture denied"), "wrangler output is never echoed");
  assert.equal(failed.stdout, "");
});

const ROLLBACK_VERSION_ID = "11111111-2222-4333-8444-555555555555";

function cliWithStubbedVersionsView(
  stubStdout,
  { exitCode = 0, versionId = ROLLBACK_VERSION_ID, stubStderr = "", worker } = {},
) {
  const scratch = mkdtempSync(
    join(
      process.env.PAPERCLIP_RUN_SCRATCH_DIR ?? process.env.PAPERCLIP_SCRATCH_DIR ?? tmpdir(),
      "wrangler-versions-stub-",
    ),
  );
  try {
    writeFileSync(
      join(scratch, "npx"),
      `#!${process.execPath}
import { writeSync } from "node:fs";
const expected = ["wrangler", "versions", "view", process.env.EXPECTED_VERSION, "--name", process.env.EXPECTED_WORKER, "--json"];
if (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(expected)) {
  console.error("unexpected wrangler invocation: " + process.argv.slice(2).join(" "));
  process.exit(2);
}
if (process.env.STUB_STDERR) writeSync(2, process.env.STUB_STDERR);
writeSync(1, process.env.STUB_STDOUT);
process.exit(Number(process.env.STUB_EXIT));
`,
      { mode: 0o700 },
    );
    const result = spawnSync(
      process.execPath,
      ["ci/check-production-secrets.mjs", "--rollback-version"],
      {
        encoding: "utf8",
        timeout: 30_000,
        env: {
          ...process.env,
          PATH: `${scratch}:${process.env.PATH}`,
          STUB_STDOUT: stubStdout,
          STUB_STDERR: stubStderr,
          STUB_EXIT: String(exitCode),
          EXPECTED_VERSION: versionId,
          EXPECTED_WORKER: worker || "two-web-next-production",
          ROLLBACK_VERSION_ID: versionId,
          ROLLBACK_WORKER_NAME: worker ?? "",
        },
      },
    );
    assert.equal(result.error, undefined);
    return result;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

test("rollback-version CLI passes on the target version and prints names only", () => {
  const result = cliWithStubbedVersionsView(versionAllPresent);
  assert.equal(result.status, 0);
  for (const name of REQUIRED_PRODUCTION_SECRETS) {
    assert.ok(result.stdout.includes(name), `stdout must list ${name}`);
  }
  assert.equal(result.stderr, "");
});

test("rollback-version CLI reads the staging Worker only when asked, and refuses other names", () => {
  const staging = cliWithStubbedVersionsView(versionAllPresent, { worker: "two-web-next" });
  assert.equal(staging.status, 0);
  const production = cliWithStubbedVersionsView(versionAllPresent, {
    worker: "two-web-next-production",
  });
  assert.equal(production.status, 0);
  for (const worker of ["two-web-next-jobs", "two-web-next;id", "Two-Web-Next"]) {
    const refused = cliWithStubbedVersionsView(versionAllPresent, { worker });
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /ROLLBACK_WORKER_NAME must be one of/);
    assert.equal(refused.stdout, "");
  }
});

test("rollback-version CLI fails closed on a missing target secret and on bad input", () => {
  const missing = cliWithStubbedVersionsView(
    JSON.stringify({
      id: ROLLBACK_VERSION_ID,
      resources: { bindings: [{ name: "SESSION_SECRET", type: "secret_text" }] },
    }),
  );
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Rollback target version is missing/);
  assert.equal(missing.stdout, "");

  const failed = cliWithStubbedVersionsView('{"error":"fixture denied"}', { exitCode: 1 });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /Could not verify rollback target version secrets/);
  assert.ok(!failed.stderr.includes("fixture denied"), "wrangler output is never echoed");
  assert.equal(failed.stdout, "");

  const badId = cliWithStubbedVersionsView(versionAllPresent, {
    versionId: "not-a-uuid; rm -rf /",
  });
  assert.equal(badId.status, 1);
  assert.match(badId.stderr, /ROLLBACK_VERSION_ID must be a Worker Version ID/);
  assert.equal(badId.stdout, "");
});

test("rollback-version CLI keeps child stderr out of both parent streams on success", () => {
  const canary = "synthetic-versions-view-stderr-canary-success";
  const result = cliWithStubbedVersionsView(versionAllPresent, {
    stubStderr: `${canary}\n`,
  });
  assert.equal(result.status, 0);
  for (const name of REQUIRED_PRODUCTION_SECRETS) {
    assert.ok(result.stdout.includes(name), `stdout must list ${name}`);
  }
  assert.ok(!result.stdout.includes('"name"'), "stdout must not forward the raw child JSON");
  assert.equal(result.stderr, "");
  assertNoChildCanary(result, canary);
});

test("rollback-version CLI keeps child stdout and stderr out of both parent streams on nonzero exit", () => {
  const stdoutCanary = "synthetic-versions-view-stdout-canary-nonzero";
  const stderrCanary = "synthetic-versions-view-stderr-canary-nonzero";
  const result = cliWithStubbedVersionsView(`${stdoutCanary}\n`, {
    exitCode: 42,
    stubStderr: `${stderrCanary}\n`,
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Could not verify rollback target version secrets/);
  assert.equal(result.stdout, "");
  assertNoChildCanary(result, stdoutCanary, stderrCanary);
});

function assertNoChildCanary(result, ...canaries) {
  for (const canary of canaries) {
    assert.ok(
      !result.stdout.includes(canary),
      `parent stdout must not forward child output ${canary}`,
    );
    assert.ok(
      !result.stderr.includes(canary),
      `parent stderr must not forward child output ${canary}`,
    );
  }
}

test("CLI keeps child stderr out of both parent streams on success", () => {
  const canary = "synthetic-child-stderr-canary-success";
  const result = cliWithStubbedWrangler(allPresent, { stubStderr: `${canary}\n` });
  assert.equal(result.status, 0);
  for (const name of REQUIRED_PRODUCTION_SECRETS) {
    assert.ok(result.stdout.includes(name), `stdout must list ${name}`);
  }
  assert.ok(!result.stdout.includes('"name"'), "stdout must not forward the raw child JSON");
  assert.equal(result.stderr, "");
  assertNoChildCanary(result, canary);
});

test("CLI keeps child stdout and stderr out of both parent streams on nonzero exit", () => {
  const stdoutCanary = "synthetic-child-stdout-canary-nonzero";
  const stderrCanary = "synthetic-child-stderr-canary-nonzero";
  const result = cliWithStubbedWrangler(`${stdoutCanary}\n`, {
    exitCode: 42,
    stubStderr: `${stderrCanary}\n`,
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Could not verify production Worker secrets/);
  assert.equal(result.stdout, "");
  assertNoChildCanary(result, stdoutCanary, stderrCanary);
});

test("CLI keeps child stdout and stderr out of both parent streams on malformed JSON", () => {
  const stdoutCanary = "synthetic-child-stdout-canary-malformed";
  const stderrCanary = "synthetic-child-stderr-canary-malformed";
  const result = cliWithStubbedWrangler(`not json ${stdoutCanary}`, {
    stubStderr: `${stderrCanary}\n`,
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Could not verify production Worker secrets/);
  assert.equal(result.stdout, "");
  assertNoChildCanary(result, stdoutCanary, stderrCanary);
});

test("CLI keeps child stderr out of both parent streams when a required secret is missing", () => {
  const canary = "synthetic-child-stderr-canary-missing";
  const result = cliWithStubbedWrangler(JSON.stringify([{ name: "SESSION_SECRET" }]), {
    stubStderr: `${canary}\n`,
  });
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /Missing production Worker secret.*DISCORD_CLIENT_SECRET.*DISCORD_BOT_TOKEN/,
  );
  assert.equal(result.stdout, "");
  assertNoChildCanary(result, canary);
});

test("backup docs name the real R2 key layout from prefix() / manifest_key()", () => {
  const script = readFileSync(new URL("../bin/db-backup.sh", import.meta.url), "utf8");
  assert.match(
    script,
    /prefix\(\) \{ printf '%s\/%s-%s'/,
    "expected prefix() to build <prefix>/<branch>-<branch> in bin/db-backup.sh",
  );
  assert.match(
    script,
    /manifest_key\(\) \{ printf '%s\/%s-%s\/MANIFEST\.txt'/,
    "expected manifest_key() to build <prefix>/<branch>-<branch>/MANIFEST.txt",
  );

  const docs = readFileSync(new URL("../docs/db-migrations.md", import.meta.url), "utf8");
  const start = docs.indexOf("## Backups");
  assert.ok(start >= 0, "expected a Backups section in docs/db-migrations.md");
  const end = docs.indexOf("## ", start + "## ".length);
  const backups = docs.slice(start, end < 0 ? undefined : end);
  assert.ok(
    backups.includes("neon/<branch>-<branch>-<UTC>.dump"),
    "Backups layout must name the real daily key neon/<branch>-<branch>-<UTC>.dump",
  );
  assert.ok(
    backups.includes("neon/<branch>-<branch>/MANIFEST.txt"),
    "Backups layout must name the real manifest neon/<branch>-<branch>/MANIFEST.txt",
  );
  assert.ok(
    !backups.includes("neon-staging/neon-") && !backups.includes("neon-production/neon-"),
    "Backups layout must not use the old neon-staging/neon- prefix",
  );

  const runbook = readFileSync(new URL("../docs/runbook.md", import.meta.url), "utf8");
  assert.ok(
    !runbook.includes("older examples in `docs/db-migrations.md`"),
    "runbook must not carry the older-examples caveat once the docs agree",
  );
  assert.ok(
    runbook.includes("neon/staging-staging/MANIFEST.txt"),
    "runbook must keep the staging manifest example",
  );
});

const ENV_SECRET_NAME = /(SECRET|TOKEN)/;

function extractTypeBlockRange(source, typeName) {
  const decl = new RegExp(`\\btype\\s+${typeName}\\b`).exec(source);
  assert.ok(decl, `expected type ${typeName}`);
  const start = source.indexOf("{", decl.index);
  assert.ok(start >= 0, `expected body for type ${typeName}`);
  let depth = 0;
  let single = false;
  let double = false;
  let backtick = false;
  let lineComment = false;
  let blockComment = false;
  let escaped = false;
  for (let i = start; i < source.length; i++) {
    const c = source[i];
    const next = source[i + 1];
    if (lineComment) {
      if (c === "\n") lineComment = false;
      continue;
    }
    if (blockComment) {
      if (c === "*" && next === "/") {
        blockComment = false;
        i++;
      }
      continue;
    }
    if (single) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === "'") single = false;
      continue;
    }
    if (double) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') double = false;
      continue;
    }
    if (backtick) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === "`") backtick = false;
      continue;
    }
    if (c === "/" && next === "/") {
      lineComment = true;
      i++;
      continue;
    }
    if (c === "/" && next === "*") {
      blockComment = true;
      i++;
      continue;
    }
    if (c === "'") {
      single = true;
      continue;
    }
    if (c === '"') {
      double = true;
      continue;
    }
    if (c === "`") {
      backtick = true;
      continue;
    }
    if (c === "{") depth++;
    if (c === "}") {
      depth--;
      if (depth === 0) return { block: source.slice(start, i + 1), end: i };
    }
  }
  throw new Error(`Unterminated ${typeName} body`);
}

function extractTypeBlock(source, typeName) {
  return extractTypeBlockRange(source, typeName).block;
}

function assertClosedWithSemicolon(source, typeName) {
  const { end } = extractTypeBlockRange(source, typeName);
  const tail = stripCommentsAndStrings(source.slice(end + 1)).trimStart();
  assert.ok(
    tail.startsWith(";"),
    `${typeName} must end with \`};\`: a type joined after the body needs parser + pin support`,
  );
}

function assertEnvIntersectionShape(source) {
  const agentDecl = /\btype\s+AgentEventsEnv\s*=\s*([^{\n]*)\{/.exec(source);
  assert.ok(agentDecl, "expected an AgentEventsEnv header");
  assert.equal(
    agentDecl[1].trim(),
    "",
    "AgentEventsEnv must stay `= {...}`: a new intersection half needs parser + pin support",
  );
  const decl = /\btype\s+Env\s*=\s*([^\n{]*)\{/.exec(source);
  assert.ok(decl, "expected an Env intersection header");
  assert.equal(
    decl[1].trim(),
    "AgentEventsEnv &",
    "Env must stay `AgentEventsEnv & {...}`: a new intersection half needs parser + pin support",
  );
  assertClosedWithSemicolon(source, "AgentEventsEnv");
  assertClosedWithSemicolon(source, "Env");
}

function stripCommentsAndStrings(text) {
  let out = "";
  let i = 0;
  const n = text.length;
  let quote = null;
  let lineComment = false;
  let blockComment = false;
  let escaped = false;
  while (i < n) {
    const c = text[i];
    const next = text[i + 1];
    if (lineComment) {
      if (c === "\n") {
        lineComment = false;
        out += c;
      } else {
        out += " ";
      }
      i++;
      continue;
    }
    if (blockComment) {
      if (c === "*" && next === "/") {
        blockComment = false;
        out += "  ";
        i += 2;
      } else {
        out += c === "\n" ? "\n" : " ";
        i++;
      }
      continue;
    }
    if (quote) {
      out += c === "\n" ? "\n" : " ";
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === quote) quote = null;
      i++;
      continue;
    }
    if (c === "/" && next === "/") {
      lineComment = true;
      out += "  ";
      i += 2;
      continue;
    }
    if (c === "/" && next === "*") {
      blockComment = true;
      out += "  ";
      i += 2;
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      quote = c;
      out += " ";
      i++;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

function topLevelFields(stripped) {
  const depthAt = new Array(stripped.length);
  let depth = 0;
  for (let i = 0; i < stripped.length; i++) {
    depthAt[i] = depth;
    if (stripped[i] === "{") depth++;
    else if (stripped[i] === "}") depth--;
  }
  const fields = [];
  const field = /\b([A-Z][A-Z0-9_]*)\s*(\?)?\s*:/g;
  let match;
  while ((match = field.exec(stripped)) !== null) {
    if (depthAt[match.index] !== 1) continue;
    fields.push({ name: match[1], optional: match[2] === "?" });
  }
  return fields;
}

export function requiredEnvSecretNames(source) {
  assertEnvIntersectionShape(source);
  const blocks = [extractTypeBlock(source, "AgentEventsEnv"), extractTypeBlock(source, "Env")];
  const names = new Set();
  for (const block of blocks) {
    for (const { name, optional } of topLevelFields(stripCommentsAndStrings(block))) {
      if (optional) continue;
      if (!ENV_SECRET_NAME.test(name)) continue;
      names.add(name);
    }
  }
  return [...names].sort();
}

const FIXTURE_ENV_BASE = `export type AgentEventsEnv = {
  BOT_ENDPOINT_URL?: string;
  BOT_KEY_ID?: string;
  BOT_SHARED_SECRET?: string;
};
export type Env = AgentEventsEnv & {
  APP_URL: string;
  DISCORD_CLIENT_SECRET: string;
  DISCORD_BOT_TOKEN: string;
  SESSION_SECRET: string;
};
`;

test("REQUIRED_PRODUCTION_SECRETS equals the required secret fields of Env", () => {
  const source = readFileSync(new URL("../src/env.ts", import.meta.url), "utf8");
  assert.deepEqual([...REQUIRED_PRODUCTION_SECRETS].sort(), requiredEnvSecretNames(source));
});

test("fixture Env round-trip: new required secret diverges until the gate set is updated", () => {
  assert.deepEqual(requiredEnvSecretNames(FIXTURE_ENV_BASE), [
    "DISCORD_BOT_TOKEN",
    "DISCORD_CLIENT_SECRET",
    "SESSION_SECRET",
  ]);
  const withDummy = FIXTURE_ENV_BASE.replace(
    "SESSION_SECRET: string;",
    "SESSION_SECRET: string;\n  DUMMY_REQUIRED_SECRET: string;",
  );
  const extracted = requiredEnvSecretNames(withDummy);
  assert.ok(extracted.includes("DUMMY_REQUIRED_SECRET"), "extraction must see the dummy secret");
  assert.notDeepEqual(
    [...REQUIRED_PRODUCTION_SECRETS].sort(),
    extracted,
    "a new required Env secret must fail the pin",
  );
  assert.deepEqual(
    [...REQUIRED_PRODUCTION_SECRETS, "DUMMY_REQUIRED_SECRET"].sort(),
    extracted,
    "updating the gate set to include it must pass",
  );
});

test("fixture Env ignores comments, strings and nested type keys", () => {
  const withNoise = FIXTURE_ENV_BASE.replace(
    "SESSION_SECRET: string;",
    `SESSION_SECRET: string;
  // OLD_TOKEN: removed, must never count as a required secret
  /* MULTI_SECRET: still a comment, must never count */
  NESTED?: { FOO_TOKEN: string; inner: { BAR_SECRET: string } };
  NESTED_REQUIRED: { BAZ_TOKEN: string };
  NOTE: "see QUX_TOKEN in the manual";`,
  );
  assert.deepEqual(
    requiredEnvSecretNames(withNoise),
    requiredEnvSecretNames(FIXTURE_ENV_BASE),
    "comments, string literals and nested keys must not change the pin",
  );
});

test("fixture Env intersection shape change fails closed", () => {
  const withHalf = FIXTURE_ENV_BASE.replace(
    "export type Env = AgentEventsEnv & {",
    "export type Env = AgentEventsEnv & PayEnv & {",
  );
  assert.throws(
    () => requiredEnvSecretNames(withHalf),
    /AgentEventsEnv &/,
    "a new Env intersection half must fail the pin until the parser supports it",
  );
  const withSuffix =
    FIXTURE_ENV_BASE.replace(
      "  SESSION_SECRET: string;\n};",
      "  SESSION_SECRET: string;\n} & PayEnv;",
    ) + "export type PayEnv = { PAY_SECRET: string };\n";
  assert.throws(
    () => requiredEnvSecretNames(withSuffix),
    /needs parser \+ pin support/,
    "a type joined after the Env body must fail the pin until the parser supports it",
  );
  const withAgentHalf = FIXTURE_ENV_BASE.replace(
    "export type AgentEventsEnv = {",
    "export type AgentEventsEnv = BaseEnv & {",
  );
  assert.throws(
    () => requiredEnvSecretNames(withAgentHalf),
    /= \{\.\.\.\}/,
    "a new AgentEventsEnv intersection half must fail the pin until the parser supports it",
  );
});

test("fixture Env keeps optional secrets and public config out of the pin", () => {
  const withOptional = FIXTURE_ENV_BASE.replace(
    "SESSION_SECRET: string;",
    "SESSION_SECRET: string;\n  DUMMY_OPTIONAL_SECRET?: string;",
  );
  assert.deepEqual(
    requiredEnvSecretNames(withOptional),
    requiredEnvSecretNames(FIXTURE_ENV_BASE),
    "an optional SECRET field must not change the pin",
  );
  const extracted = requiredEnvSecretNames(FIXTURE_ENV_BASE);
  assert.ok(!extracted.includes("APP_URL"), "public required config stays out");
  for (const name of ["BOT_ENDPOINT_URL", "BOT_KEY_ID", "BOT_SHARED_SECRET"]) {
    assert.ok(!extracted.includes(name), `${name} stays out while optional`);
    assert.ok(!REQUIRED_PRODUCTION_SECRETS.includes(name), `${name} stays out of the gate set`);
  }
  const real = readFileSync(new URL("../src/env.ts", import.meta.url), "utf8");
  for (const name of ["BOT_ENDPOINT_URL", "BOT_SHARED_SECRET", "BOT_KEY_ID"]) {
    assert.match(real, new RegExp(`${name}\\s*\\?:`), `${name} must stay optional in Env`);
  }
});

test("gate keeps the BOT_* same-change note", () => {
  const gate = readFileSync(new URL("./check-production-secrets.mjs", import.meta.url), "utf8");
  assert.ok(gate.includes("BOT_ENDPOINT_URL"), "gate must still name BOT_ENDPOINT_URL");
  assert.ok(gate.includes("BOT_SHARED_SECRET"), "gate must still name BOT_SHARED_SECRET");
  assert.ok(gate.includes("BOT_KEY_ID"), "gate must still name BOT_KEY_ID");
  assert.ok(
    gate.includes("If any of them is ever made required"),
    "gate must keep the same-change note",
  );
});
