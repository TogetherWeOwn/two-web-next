// A repository or environment secret is only held back by a GitHub Environment
// when the job that reads it binds that Environment. These rules fail a pull
// request whose workflow reads one of the secrets below from any other job.
// GitHub itself refuses `secrets` in a composite action, so only workflows are read.
//
// No dependencies: CI runs this directory before `npm ci`. The parser reads the
// block layout every workflow here uses and fails closed on anything else.
const assert = require("node:assert/strict");
const { readdirSync, readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");

const reads = (names) => new RegExp(String.raw`\bsecrets\s*(?:\.\s*|\[\s*['"])(?:${names})`, "i");
const RULES = [
  { label: "PRODUCTION_*", secret: reads("PRODUCTION_"), environment: "production" },
  {
    label: "staging Cloudflare",
    secret: reads(String.raw`CLOUDFLARE_(?:API_TOKEN|ACCOUNT_ID)\b`),
    environment: "staging",
  },
];

/** Splits a workflow into its jobs and the lines outside them. */
function splitWorkflow(lines) {
  const outside = [];
  const jobs = [];
  let inJobs = false;
  for (const line of lines) {
    if (/^\S/.test(line)) inJobs = /^jobs:\s*(?:#.*)?$/.test(line);
    // Every key at this depth starts a job, whatever follows it, so an unusual
    // job line can never be counted as part of the job above it.
    if (inJobs && /^ {2}\S/.test(line)) jobs.push({ id: line.trim().split(":")[0], lines: [] });
    (inJobs && jobs.length > 0 ? jobs.at(-1).lines : outside).push(line);
  }
  return { outside, jobs };
}

/** Adds the lines that the block's YAML aliases stand for. */
function withAliases(block, lines, seen = new Set()) {
  const found = [...block];
  for (const [, name] of block.join("\n").matchAll(/(?:^|[\s[{,])\*([\w-]+)/g)) {
    if (seen.has(name)) continue;
    seen.add(name);
    const start = lines.findIndex((line) => new RegExp(`(?:^|\\s)&${name}(?=\\s|$)`).test(line));
    if (start < 0) continue;
    const indent = lines[start].search(/\S/);
    const rest = lines.slice(start + 1);
    const end = rest.findIndex((line) => /\S/.test(line) && line.search(/\S/) <= indent);
    const anchored = [lines[start], ...(end < 0 ? rest : rest.slice(0, end))];
    found.push(...withAliases(anchored, lines, seen));
  }
  return found;
}

const plain = (value) =>
  value
    .replace(/\s+#.*$/, "")
    .trim()
    .replace(/^(['"])(.*)\1$/, "$2");

function environmentOf(lines) {
  const at = lines.findIndex((line) => /^ {4}environment:/.test(line));
  if (at < 0) return undefined;
  const inline = plain(lines[at].replace(/^ {4}environment:/, "").replace(/^\s*#.*/, ""));
  if (inline !== "") return plain(/^\{(?:.*[\s,])?name:\s*([^,}]+)/.exec(inline)?.[1] ?? inline);
  for (const line of lines.slice(at + 1)) {
    if (/^ {0,4}\S/.test(line)) break;
    const name = /^ {6}name:\s*(.+)$/.exec(line);
    if (name) return plain(name[1]);
  }
  return undefined;
}

function violations(text) {
  const lines = text.split(/\r?\n/).filter((line) => !/^\s*#/.test(line));
  const { outside, jobs } = splitWorkflow(lines);
  const found = [];
  for (const { label, secret, environment } of RULES) {
    if (secret.test(outside.join("\n"))) {
      found.push(`a ${label} secret is read outside a job, where no environment can be bound`);
    }
    for (const job of jobs) {
      if (!secret.test(withAliases(job.lines, lines).join("\n"))) continue;
      const bound = environmentOf(job.lines);
      if (bound?.toLowerCase() === environment) continue;
      found.push(
        `job ${job.id} reads a ${label} secret but binds ${bound ?? "no environment"}, not ${environment}`,
      );
    }
  }
  return found;
}

const dir = join(__dirname, "..", "workflows");
const workflows = readdirSync(dir).filter((file) => /\.ya?ml$/.test(file));

for (const file of workflows) {
  test(`${file}: jobs bind the environment that guards the secrets they read`, () => {
    assert.deepEqual(violations(readFileSync(join(dir, file), "utf8")), []);
  });
}

test("the production deploy without its environment is refused", () => {
  const text = readFileSync(join(dir, "deploy-production.yml"), "utf8");
  const unbound = text.replace(/^ {4}environment:\n {6}name: production\n/m, "");
  assert.notEqual(unbound, text, "deploy-production.yml no longer binds production as expected");
  assert.deepEqual(violations(unbound), [
    "job deploy_production reads a PRODUCTION_* secret but binds no environment, not production",
  ]);
});

const workflow = (job, secret = "secrets.PRODUCTION_DATABASE_URL") => `name: fixture
on: workflow_dispatch
jobs:
${job}
    runs-on: ubuntu-24.04
    steps:
      - run: true
        env:
          VALUE: ${"${{"} ${secret} }}
`;

test("each way to bind production passes", () => {
  for (const environment of [
    " production",
    " 'production' # reviewed",
    "\n      name: production\n      url: https://example.com",
    " { url: https://example.com, name: production }",
  ]) {
    assert.deepEqual(violations(workflow(`  deploy:\n    environment:${environment}`)), []);
  }
});

test("a production secret under another environment, or a chosen one, is refused", () => {
  for (const environment of [
    " staging",
    " production-copy",
    "\n      name: staging",
    " ${{ inputs.target || 'production' }}",
  ]) {
    const found = violations(workflow(`  deploy:\n    environment:${environment}`));
    assert.equal(found.length, 1, environment);
    assert.match(found[0], /^job deploy reads a PRODUCTION_\* secret but binds .+, not production$/);
  }
});

test("bracket syntax and lower case do not hide a production secret", () => {
  for (const secret of ["secrets['PRODUCTION_DATABASE_URL']", "secrets.production_database_url"]) {
    assert.equal(violations(workflow("  deploy:", secret)).length, 1, secret);
  }
});

test("a job never borrows the environment of the job above it", () => {
  for (const line of ["  backup: # nightly", '  "backup":', "  backup: &backup"]) {
    const text = workflow(`  deploy:\n    environment: production\n${line}`);
    assert.equal(violations(text).length, 1, line);
  }
});

test("a production secret outside every job is refused", () => {
  const text = workflow("  deploy:\n    environment: production").replace(
    "jobs:\n",
    "env:\n  VALUE: ${{ secrets.PRODUCTION_DATABASE_URL }}\njobs:\n",
  );
  assert.deepEqual(violations(text), [
    "a PRODUCTION_* secret is read outside a job, where no environment can be bound",
  ]);
});

test("a YAML alias carries the secret into the job that uses it", () => {
  const text = `${workflow("  deploy:\n    environment: production").replace(
    "env:\n",
    "env: &credentials\n",
  )}  backup:
    runs-on: ubuntu-24.04
    steps:
      - run: true
        env: *credentials
`;
  assert.deepEqual(violations(text), [
    "job backup reads a PRODUCTION_* secret but binds no environment, not production",
  ]);
});

test("the staging Cloudflare credentials need the staging environment", () => {
  const secret = "secrets.CLOUDFLARE_API_TOKEN";
  assert.deepEqual(violations(workflow("  preview:\n    environment: staging", secret)), []);
  for (const job of ["  preview:", "  preview:\n    environment: production"]) {
    assert.equal(violations(workflow(job, secret)).length, 1, job);
  }
});
