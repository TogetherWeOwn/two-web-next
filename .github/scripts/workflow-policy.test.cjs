const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");

const dir = join(__dirname, "..", "workflows");
const workflows = readdirSync(dir)
  .filter((f) => /\.ya?ml$/.test(f))
  .map((f) => ({
    file: f,
    text: readFileSync(join(dir, f), "utf8").replace(/^\s*#.*\n/gm, ""),
  }));

function jobs(text) {
  const body = text.split(/^jobs:\n/m)[1] ?? "";
  const found = {};
  for (const block of body.split(/^(?=  [\w-]+:\n)/m)) {
    const name = /^  ([\w-]+):\n/.exec(block)?.[1];
    if (name) found[name] = block;
  }
  return found;
}

const workflow = (file) => workflows.find((w) => w.file === file).text;
const header = (block) => block.split(/^ {4}steps:\n/m)[0];
const steps = (block) => block.split(/^ {6}- /m).slice(1);
const canWrite = (block) =>
  /contents: write|write-all|create-github-app-token|packages: write/.test(block);
const runsProjectCode = (block) =>
  /setup-ci-deps|setup-vp@|\b(?:vp|pnpm|npm|npx|yarn|bun|cargo|uv|pip|poetry|go|make) (?:install|i|ci|run|build|test|exec|sync|get|generate)\b/.test(
    block,
  );

for (const { file, text } of workflows) {
  test(`${file}: third-party actions are pinned to a full commit SHA`, () => {
    for (const m of text.matchAll(/^\s*-?\s*uses:\s*([^\s#]+)/gm)) {
      const ref = m[1];
      if (ref.startsWith("./") || ref.startsWith("$/") || ref.startsWith("docker://")) continue;
      assert.match(ref, /@[0-9a-f]{40}$/, `${ref} is not pinned to a commit SHA`);
    }
  });

  test(`${file}: permissions are declared, at the top or on every job`, () => {
    if (/^permissions:/m.test(text)) return;
    for (const [name, block] of Object.entries(jobs(text))) {
      assert.match(header(block), /^ {4}permissions:/m, `${name} has no permissions block`);
    }
  });

  test(`${file}: secrets reach steps, never the whole workflow or job`, () => {
    const top = text.split(/^jobs:\n/m)[0];
    assert.doesNotMatch(top, /secrets\./, "workflow-level env holds a secret");
    for (const [name, block] of Object.entries(jobs(text))) {
      if (/^ {4}uses: /m.test(block)) continue;
      const env = /^ {4}env:\n((?: {6}.*\n)*)/m.exec(header(block))?.[1] ?? "";
      assert.doesNotMatch(env, /secrets\./, `${name} puts a secret in job-level env`);
    }
  });

  test(`${file}: no job both holds a write token and installs or runs project code`, () => {
    for (const [name, block] of Object.entries(jobs(text))) {
      if (/^ {4}uses: /m.test(block)) continue;
      assert.ok(!(canWrite(block) && runsProjectCode(block)), `${name} can write and runs code`);
    }
  });

  if (/^\s*pull_request_target:/m.test(text)) {
    test(`${file}: pull_request_target never checks out the pull request's code`, () => {
      assert.doesNotMatch(
        text,
        /ref:\s*\$\{\{\s*github\.event\.pull_request\.head\.(?:sha|ref)/,
        "pull_request_target runs with secrets; checking out the PR head runs untrusted code with them",
      );
    });
  }
}

// The names under `on:`, in any of the forms that GitHub accepts. An inline mapping also returns its inner keys.
function triggers(text) {
  const [, inline, block] = /^["']?on["']?:(.*)\n((?:(?: .*)?\n)*)/m.exec(text);
  const flow = inline.replace(/#.*/, "").trim();
  if (flow) return `${flow}\n${block.replace(/#.*/g, "")}`.match(/\w+/g) ?? [];
  const indent = /^ +/.exec(block)[0];
  return [...block.matchAll(new RegExp(`^${indent}(?:- *)?["']?(\\w+)`, "gm"))].map((m) => m[1]);
}

// A job reaches production through the environment that holds its credentials, or by starting a workflow that does.
const reachesProduction = (text) =>
  Object.values(jobs(text)).some((block) =>
    /production|\$\{\{/i.test(/^ {4}environment:(.*\n(?: {6}.*\n)*)/m.exec(block)?.[1] ?? ""),
  ) || /(?:workflow run|workflows\/|workflow_id:) *["']?(?:deploy|recover)-[\w-]*production/.test(text);

test("only a manual run can reach production except the pinned recovery schedule", () => {
  const reaching = workflows.filter(({ file, text }) => file === "recover-production.yml" || reachesProduction(text));
  assert.ok(reaching.some(({ file }) => file === "deploy-production.yml"), "deploy-production.yml is not recognized");
  for (const { file, text } of reaching) {
    if (file === "recover-production.yml") {
      // Only this reviewed workflow can reconcile recorded decisions on a timer.
      // Pin the entire file, including the gate, so no other step or trigger gets this permission.
      const bytes = readFileSync(join(dir, file));
      assert.equal(require("node:crypto").createHash("sha256").update(bytes).digest("hex"),
        "7e7e20f813d0a1700a3fe74df6b632d434b30af6248cd7d79c15c07444a69fb5", "unexpected production recovery workflow");
      assert.deepEqual(triggers(text), ["schedule", "workflow_dispatch"]);
      assert.deepEqual(ungatedJobs(text), []);
      continue;
    }
    assert.deepEqual(triggers(text), ["workflow_dispatch"], `${file} can reach production without a manual run`);
  }
});

// Evaluates the `if` of a job or step, on one line or several, for one run.
const starts = (text, ref, operation, repository = "TogetherWeOwn/two-web-next") => {
  const [, raw] = /^(?: {4}| {8})if:(.*\n(?: {6,}(?! |[\w-]+:).*\n)*)/m.exec(text) ?? [null, "true"];
  const expression = raw
    .replace(/^\s*[>|]-?\s*\n/, "")
    .replace(/\$\{\{|\}\}/g, "")
    .trim();
  return Boolean(
    new Function("github", "inputs", "startsWith", "always", "needs", `return (${expression})`)(
      { ref, ref_protected: true, repository, event_name: "workflow_dispatch" },
      { operation },
      (value, prefix) => value.startsWith(prefix),
      () => true,
      { deploy_production: { result: "failure" } },
    ),
  );
};
const environmentName = (block) => {
  const [, inline, nested] = /^ {4}environment:(.*)\n((?: {6}.*\n)*)/m.exec(block) ?? [null, "", ""];
  return inline.trim() || (/^ {6}name:(.*)$/m.exec(nested)?.[1] ?? nested);
};
// A name that is an expression can be `production`, whatever the rest of the file says.
const productionJobs = (all) =>
  all.flatMap(({ file, text }) =>
    Object.entries(jobs(text))
      .filter(([, block]) => /production|\$\{\{/i.test(environmentName(block)))
      .map(([name, block]) => ({ name: `${file} ${name}`, block })),
  );
const operations = /^ {8}options: \[(.+)\]$/m.exec(workflow("deploy-production.yml"))[1].split(", ");
const productionTag = "refs/tags/production-20261228-050000";

test("a job gets the production environment only on a production- tag", () => {
  for (const [environment, count] of [
    [" production", 1],
    ["\n      name: production", 1],
    [" { name: production }", 1],
    [" ${{ inputs.environment }}", 1],
    ["\n      url: https://example.com\n      name: ${{ inputs.environment }}", 1],
    [" staging", 0],
    ["\n      name: staging\n      url: ${{ steps.x.outputs.url }}", 0],
  ]) {
    const text = `on: workflow_dispatch\njobs:\n  new:\n    environment:${environment}\n    steps:\n      - run: true\n`;
    assert.equal(productionJobs([{ file: "new.yml", text }]).length, count, environment);
  }
  const found = productionJobs(workflows);
  assert.deepEqual(
    found.map(({ name }) => name),
    [
      "deploy-production.yml deploy_production",
      "deploy-production.yml recover_production",
      "read-migration-ledger.yml read_ledger",
      "recover-production.yml recover_production",
    ],
  );
  assert.deepEqual(operations, ["deploy", "rotate-web-secrets", "privacy-edge-attach", "privacy-edge-detach"]);
  for (const { name, block } of found) {
    for (const operation of operations) {
      const allowed = name !== "deploy-production.yml recover_production" || !operation.startsWith("privacy-");
      assert.equal(starts(block, productionTag, operation), allowed, `${name} refuses the tag for ${operation}`);
      assert.equal(starts(block, productionTag, operation, "someone/fork"), false, `${name} runs in a fork`);
      for (const ref of [
        "refs/heads/main",
        "refs/heads/production-x",
        "refs/tags/main",
        "refs/tags/v2026.1228.0",
        "refs/tags/preproduction-1",
      ]) {
        assert.equal(starts(block, ref, operation), false, `${name} gets production on ${ref} for ${operation}`);
      }
    }
  }
});

test("the deploy migrates production only from a production- tag, staging only from main", async () => {
  const { assertMigrationAdmission } = await import("../../ci/migration-admission.mjs");
  const admits = (MIGRATION_TARGET, GITHUB_REF) => {
    try {
      assertMigrationAdmission({ MIGRATION_TARGET, GITHUB_REF, STAGING_MIGRATION_HOLD: "false" });
      return true;
    } catch {
      return false;
    }
  };
  assert.equal(admits("production", productionTag), true);
  for (const ref of [undefined, "refs/heads/main", "refs/heads/production-x", "refs/tags/v2026.1228.0"]) {
    assert.equal(admits("production", ref), false, `production migrates on ${ref}`);
  }
  assert.equal(admits("staging", "refs/heads/main"), true);
  for (const ref of [undefined, productionTag, "refs/heads/x"]) {
    assert.equal(admits("staging", ref), false, `staging migrates on ${ref}`);
  }
});

test("the manual-run rule sees an automatic trigger in every form", () => {
  for (const on of [
    "on:\n  push:\n    branches:\n      - main\n  workflow_dispatch:\n",
    "on:\n  workflow_dispatch:\n  schedule:\n    - cron: \"17 9 * * *\"\n",
    "on:\n  workflow_run: # after CI\n    workflows: [CI]\n",
    "on:\n  - workflow_dispatch\n  - push\n",
    "on: [push, workflow_dispatch]\n",
    "on: [workflow_dispatch,\n  push]\n",
    "on: [\n  workflow_dispatch, push]\n",
    "on: push\n",
    "on: { push: { branches: [main] } }\n",
  ]) {
    assert.notDeepEqual(triggers(`name: x\n\n${on}\njobs:\n`), ["workflow_dispatch"], on);
  }
  assert.deepEqual(triggers("on:\n  workflow_dispatch:\n    inputs:\n      push:\n        type: string\n\njobs:\n"), [
    "workflow_dispatch",
  ]);
});

test("a run that stops before it deploys leaves the production status of its commit alone", () => {
  const publish = jobs(workflow("deploy-production.yml"));
  const step = steps(publish["deploy_production"]).find((text) => text.includes("createCommitStatus"));
  assert.match(step, /^ {8}if: .*always\(\).*steps\.deploy\.outcome != '' && steps\.deploy\.outcome != 'skipped'/m);
  assert.ok(steps(publish["deploy_production"]).some((text) => /^(?: {8})?id: deploy$/m.test(text)));
});

test("only recovery may use a checked ancestor after main advances", (t) => {
  const bin = mkdtempSync(join(tmpdir(), "recovery-gate-"));
  t.after(() => rmSync(bin, { recursive: true }));
  writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash
case "$2" in
  */check-runs*) echo "$CHECKS" ;;
  */compare/*) echo "$COMPARE" ;;
  */commits/main) echo '{"sha":"later"}' ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  const result = (job, check, status) => spawnSync("bash", [join(__dirname, "release-gate.sh"), "--recovery"], {
    env: {
      PATH: `${bin}:${process.env.PATH}`, GITHUB_JOB: job, GITHUB_REPOSITORY: "o/r", GITHUB_SHA: "previous",
      CHECKS: JSON.stringify({ check_runs: [{ conclusion: check }] }), COMPARE: JSON.stringify({ status }),
    },
  }).status;
  assert.equal(result("recover_production", "success", "ahead"), 0);
  assert.notEqual(result("recover_production", "failure", "ahead"), 0);
  assert.notEqual(result("recover_production", "success", "diverged"), 0);
  assert.notEqual(result("deploy_production", "success", "ahead"), 0);
});

test("a release stops unless its commit is the head of main with a passed Check", (t) => {
  const bin = mkdtempSync(join(tmpdir(), "release-gate-"));
  t.after(() => rmSync(bin, { recursive: true }));
  writeFileSync(
    join(bin, "gh"),
    '#!/usr/bin/env bash\ncase $2 in\n  */commits/main) cat "$MAIN" ;;\n  */check-runs\\?check_name=Check*) echo "$CHECKS"; [[ -z $NEXT ]] || echo "$NEXT" > "$MAIN" ;;\n  *) exit 1 ;;\nesac\n',
    { mode: 0o755 },
  );
  const sha = "a".repeat(40);
  // `next` is where main moves to while the gate reads the Check.
  const gateWhile = (next, main, ...check_runs) => {
    writeFileSync(join(bin, "main"), main && JSON.stringify({ sha: main }));
    return spawnSync("bash", [join(__dirname, "release-gate.sh")], {
      encoding: "utf8",
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        GITHUB_REPOSITORY: "o/r",
        GITHUB_SHA: sha,
        MAIN: join(bin, "main"),
        NEXT: next && JSON.stringify({ sha: next }),
        CHECKS: JSON.stringify({ check_runs }),
      },
    });
  };
  const gate = (...answers) => gateWhile("", ...answers);
  const passed = { status: "completed", conclusion: "success" };
  assert.equal(gate(sha, passed).status, 0);
  const moved = gate("b".repeat(40), passed);
  assert.equal(moved.status, 1);
  assert.match(moved.stdout, /main is at b{40}/);
  assert.equal(gateWhile("b".repeat(40), sha, passed).status, 1, "main moved while the gate read the Check");
  for (const [name, stopped] of Object.entries({
    failed: gate(sha, { status: "completed", conclusion: "failure" }),
    "still running": gate(sha, { status: "in_progress", conclusion: null }),
    "one of two failed": gate(sha, passed, { status: "completed", conclusion: "failure" }),
    missing: gate(sha),
    "unreadable main": gate("", passed),
  })) {
    assert.notEqual(stopped.status, 0, `a release starts with a Check that is ${name}`);
  }
});

// The gate counts only as a step of its own that runs for every deploy and whose failure stops the job. The privacy
// operations deploy no commit: attach checks its own conditions, and a detach must work while `main` is red.
const deploys = "        if: inputs.operation == 'deploy' || inputs.operation == 'rotate-web-secrets'\n";
const everyDeploy = (step) => step.replace(deploys, "");
const gateStep = (step) =>
  /^ {8}run: bash \.github\/scripts\/release-gate\.sh$/m.test(step) &&
  !/^(?: {8})?(?:if|continue-on-error):/m.test(everyDeploy(step));

function ungatedJobs(text) {
  return Object.entries(jobs(text))
    .filter(([, block]) => {
      const all = steps(block);
      const secret = all.findIndex((step) => /secrets\./.test(step));
      const gate = all.findIndex((step) =>
        gateStep(block.startsWith("  recover_production:\n") ? step.replace("release-gate.sh --recovery", "release-gate.sh") : step),
      );
      return /^ {4}continue-on-error:/m.test(header(block)) || (secret >= 0 && (gate < 0 || gate >= secret));
    })
    .map(([name]) => name);
}

test("each production job checks its commit before it reads a secret", () => {
  const text = workflow("deploy-production.yml");
  assert.deepEqual(ungatedJobs(text), []);
  const run = "        run: bash .github/scripts/release-gate.sh\n";
  for (const broken of [
    "",
    `        if: false\n${run}`,
    // A secret rotation deploys the commit too, so a gate for one of the two is not enough.
    `        if: inputs.operation == 'deploy'\n${run}`,
    `        if: inputs.operation == 'rotate-web-secrets'\n${run}`,
    `        continue-on-error: true\n${run}`,
    `${run}        env:\n          TOKEN: \${{ secrets.TOKEN }}\n`,
  ]) {
    assert.notDeepEqual(ungatedJobs(text.replace(run, broken)), [], broken || "the gate removed");
  }
});

test("each operation checks its commit once, before a step reads a secret", () => {
  const all = steps(jobs(workflow("deploy-production.yml")).deploy_production);
  const early = all.slice(
    0,
    all.findIndex((step) => /secrets\./.test(step)),
  );
  for (const operation of operations) {
    const checks = early
      .filter((step) => starts(step, productionTag, operation) && !/continue-on-error/.test(step))
      .flatMap((step) => /^ {8}run: bash \.github\/scripts\/(release-gate|on-main)\.sh$/m.exec(step)?.[1] ?? []);
    assert.deepEqual(checks, [operation.startsWith("privacy-edge-") ? "on-main" : "release-gate"], operation);
  }
});

// The job holds the production database URL, so its steps are pinned: a new one has to be added here.
const ledgerRules = (text) => {
  const block = jobs(text).read_ledger;
  const all = steps(block);
  const group = (from) => /^concurrency:\n(?: {2}.*\n)+/m.exec(from)?.[0];
  const holders = all.filter((step) => /secrets/.test(step));
  return {
    "runs exactly the pinned steps":
      Object.keys(jobs(text)).join() === "read_ledger" &&
      all.map((step) => /^(?: {8})?(?:uses|run): ([^@\n]+)/m.exec(step)?.[1]).join("\n") ===
        [
          "actions/checkout",
          "bash .github/scripts/on-main.sh",
          "actions/setup-node",
          "npm ci --no-audit --no-fund --ignore-scripts",
          "node ci/db-migrate.mjs read-ledger",
        ].join("\n"),
    "stops at a failed step": !/^\s*(?:- )?(?:continue-on-error|shell|defaults|container|services):/m.test(text) && !/^ {8}if:/m.test(block),
    "checks out the commit it checked": !/^\s*(?:ref|repository|path):/m.test(all[0]),
    "gives the secret only to the read":
      holders.length === 1 && holders[0] === all.at(-1) && text.match(/secrets/g).length === 1,
    "has a read-only token": /^permissions:\n  contents: read\n(?! )/m.test(text) && !/^ {4}permissions:/m.test(block),
    "takes the deploy lock": Boolean(group(text)) && group(text) === group(workflow("deploy-production.yml")),
    "starts only by hand": triggers(text).join() === "workflow_dispatch",
  };
};

test("the ledger read runs only for a commit on main, reads only, and takes the deploy lock", () => {
  const text = workflow("read-migration-ledger.yml");
  for (const [rule, holds] of Object.entries(ledgerRules(text))) assert.ok(holds, rule);
  const run = "        run: bash .github/scripts/on-main.sh\n";
  const read = "        run: node ci/db-migrate.mjs read-ledger\n";
  for (const [rule, from, to] of [
    ["runs exactly the pinned steps", run, ""],
    ["runs exactly the pinned steps", "on-main.sh\n", "on-main.sh || true\n"],
    ["runs exactly the pinned steps", "db-migrate.mjs read-ledger", "db-migrate.mjs apply"],
    ["runs exactly the pinned steps", read, `${read}      - run: node ci/db-migrate.mjs apply\n`],
    ["stops at a failed step", run, `        if: false\n${run}`],
    ["stops at a failed step", run, `        continue-on-error: true\n${run}`],
    ["checks out the commit it checked", "persist-credentials: false", "ref: x"],
    ["gives the secret only to the read", run, run + "          TOKEN: $" + "{{ secrets['TOKEN'] }}\n"],
    ["has a read-only token", "  contents: read\n", "  contents: read\n  actions: write\n"],
    ["takes the deploy lock", "two-web-next-production", "ledger"],
    ["starts only by hand", "  workflow_dispatch:\n", "  push:\n  workflow_dispatch:\n"],
  ]) {
    assert.ok(text.includes(from), from);
    assert.equal(ledgerRules(text.replace(from, to))[rule], false, `${rule}: ${to}`);
  }
});

test("a privacy operation or ledger read stops unless its commit is on main", (t) => {
  const bin = mkdtempSync(join(tmpdir(), "on-main-"));
  t.after(() => rmSync(bin, { recursive: true }));
  const sha = "a".repeat(40);
  writeFileSync(
    join(bin, "gh"),
    `#!/usr/bin/env bash\n[[ $2 == "repos/o/r/compare/${sha}...refs/heads/main?per_page=1" && -n $ANSWER ]] || exit 1\necho "$ANSWER"\n`,
    { mode: 0o755 },
  );
  const run = (answer) =>
    spawnSync("bash", [join(__dirname, "on-main.sh")], {
      encoding: "utf8",
      env: { PATH: `${bin}:${process.env.PATH}`, GITHUB_REPOSITORY: "o/r", GITHUB_SHA: sha, ANSWER: answer },
    }).status;
  for (const status of ["identical", "ahead"]) assert.equal(run(JSON.stringify({ status })), 0, status);
  for (const answer of ['{"status":"behind"}', '{"status":"diverged"}', "{}", "not JSON", ""]) {
    assert.notEqual(run(answer), 0, `a run starts on ${answer || "no answer"}`);
  }
});

test("every job that checks out code does not keep the token unless it pushes", () => {
  for (const { file, text } of workflows) {
    for (const [name, block] of Object.entries(jobs(text))) {
      for (const step of steps(block)) {
        if (!/uses: actions\/checkout@/.test(step)) continue;
        if (/persist-credentials: true/.test(step)) {
          assert.ok(canWrite(block), `${file} ${name} keeps checkout credentials but never writes`);
        }
      }
    }
  }
});

test("no workflow pushes to main, where changes land through reviewed pull requests", () => {
  for (const { file, text } of workflows) {
    assert.doesNotMatch(text, /git push[^\n]*\bmain\b/, `${file} pushes to main`);
  }
});
