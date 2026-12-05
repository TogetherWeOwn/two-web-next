import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parse } from "yaml";
import { lintWorkflows, projectWorkflow } from "./workflow-lint.mjs";

test("Boat requires trusted same-repository provenance for the whole merge group", (t) => {
  const workflow = parse(
    readFileSync(new URL("../.github/workflows/release-runner.yml", import.meta.url), "utf8"),
  );
  const [{ run }] = workflow.jobs.provenance.steps;
  const repo = "TogetherWeOwn/two-web-next";
  const [main, first, last] = ["a", "b", "c"].map((char) => char.repeat(40));
  const entry = (base, head, login = "togetherweown", type = "Bot", isCrossRepository = false) => ({
    baseCommit: { oid: base },
    headCommit: { oid: head },
    pullRequest: {
      author: { __typename: type, login },
      isCrossRepository,
      state: "OPEN",
      headRepository: { nameWithOwner: repo },
    },
  });
  const prefix = [entry(main, first), entry(first, last)];
  const directory = mkdtempSync(join(tmpdir(), "release-runner-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const output = join(directory, "output");
  const gh = `gh() {
    local query="$4"
    for selection in 'target { oid }' 'baseCommit { oid }' 'headCommit { oid }' \
      'entries(first: 100)' 'author { __typename login }' 'isCrossRepository' 'state' 'headRepository { nameWithOwner }'; do
      [[ "$query" == *"$selection"* ]] || return 1
    done
    cat
  }`;
  for (const [label, nodes, expected, trusted = "true", event = "merge_group"] of [
    ["untrusted run skips the query", prefix, false, "false"],
    ["trusted main push", [], true, "true", "push"],
    ["complete same-repository prefix", prefix, true],
    ["earlier entry is a fork", [entry(main, first, "Rick7C2", "User", true), prefix[1]], false],
    [
      "earlier author is untrusted",
      [entry(main, first, "togetherweown", "User"), prefix[1]],
      false,
    ],
    ["earlier entry is missing", [prefix[1]], false],
    ["queue head has changed", [prefix[0]], false],
  ]) {
    const response = {
      data: { repository: { ref: { target: { oid: main } }, mergeQueue: { entries: { nodes } } } },
    };
    writeFileSync(output, "");
    const result = spawnSync(
      "bash",
      ["--noprofile", "--norc", "-euo", "pipefail", "-c", `${gh}\n${run}`],
      {
        env: {
          PATH: process.env.PATH,
          GITHUB_OUTPUT: output,
          MERGE_SHA: last,
          GITHUB_REPOSITORY: repo,
          GITHUB_EVENT_NAME: event,
          TRUSTED: trusted,
        },
        input: JSON.stringify(response),
        encoding: "utf8",
      },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(output, "utf8"), `eligible=${expected}\n`, label);
  }
});

const workflow = (
  concurrency,
  job = "    runs-on: ubuntu-latest\n    steps:\n      - run: echo fixture\n",
) => `name: fixture\non: push\n${concurrency}jobs:\n  test:\n${job}`;
const block = (value = "max", cancel = "false") =>
  `concurrency:\n  group: fixture-\${{ github.ref }}\n  cancel-in-progress: ${cancel}\n  queue: ${value}\n`;

for (const value of ["max", "single"]) {
  test(`validates workflow and job ${value} queues and preserves source locations`, () => {
    const source = workflow(
      block(value),
      `    ${block(value).replaceAll("\n", "\n    ").trimEnd()}\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo fixture\n`,
    );
    const projected = projectWorkflow(source);
    assert.equal(projected.length, source.length);
    assert.equal(projected.split("\n").length, source.split("\n").length);
    assert.doesNotMatch(projected, /queue:/);
    assert.equal(
      projected,
      source.replace(/queue: (?:max|single)/g, (match) => " ".repeat(match.length)),
    );
    assert.match(projected, /fixture-\$\{\{ github.ref \}\}/);
  });
}

test("queue also accepts absent cancellation and leaves no-queue YAML byte-identical", () => {
  const source = workflow(block().replace("  cancel-in-progress: false\n", ""));
  assert.doesNotMatch(projectWorkflow(source), /queue:/);
  const ordinary = workflow("concurrency: fixture\n");
  assert.equal(projectWorkflow(ordinary), ordinary);
});

for (const value of [
  "unknown",
  "true",
  "12",
  "[max]",
  "{mode: max}",
  "'max'",
  '"max"',
  "${{ github.ref }}",
  "",
  "|\n    max",
]) {
  test(`rejects invalid queue ${JSON.stringify(value)}`, () => {
    assert.throws(() => projectWorkflow(workflow(block(value))), /queue/);
  });
}
for (const cancel of ["true", "'false'", "${{ false }}", "[false]"]) {
  test(`rejects incompatible cancellation ${cancel}`, () => {
    assert.throws(() => projectWorkflow(workflow(block("max", cancel))), /cancel-in-progress/);
  });
}

test("rejects duplicate keys, malformed YAML, flow queues and alias/merge ambiguity", () => {
  assert.throws(() => projectWorkflow(workflow(`${block()}  queue: single\n`)), /unique/i);
  assert.throws(() => projectWorkflow("jobs: ["));
  assert.throws(
    () => projectWorkflow(workflow("concurrency: {group: fixture, queue: max}\n")),
    /block-style/,
  );
  assert.throws(
    () => projectWorkflow(workflow(block().replace("group: fixture-", "group: &group fixture-"))),
    /anchors/,
  );
  assert.throws(() => projectWorkflow(workflow(`${block()}  <<: {group: fixture}\n`)), /merge/);
  assert.throws(
    () => projectWorkflow(workflow(block().replace("concurrency:", "concurrency: &shared"))),
    /anchors/,
  );
});

test("preserves unrelated environment aliases used by the deploy workflow", () => {
  const source = workflow(
    block(),
    "    runs-on: ubuntu-latest\n    steps:\n      - run: echo first\n        env: &shared-env\n          NAME: fixture\n      - run: echo second\n        env: *shared-env\n",
  );
  const projected = projectWorkflow(source);
  assert.equal(projected, source.replace("queue: max", "          "));
  assert.match(projected, /env: &shared-env/);
  assert.match(projected, /env: \*shared-env/);
});

test("preserves misplaced queue keys and every unrelated invalid field for actionlint", () => {
  const source = workflow(
    block(),
    "    queue: max\n    runs-on: ubuntu-latest\n    steps:\n      - typo: bad\n",
  );
  const projected = projectWorkflow(source);
  assert.match(projected, /    queue: max/);
  assert.match(projected, /typo: bad/);
});

test("runs pinned actionlint against supported queues and still refuses unrelated errors", () => {
  const binary = process.env.ACTIONLINT;
  assert.ok(binary, "ACTIONLINT must name the pinned CI binary");
  const lint = (source) =>
    spawnSync(
      binary,
      ["-shellcheck=", "-pyflakes=", "-stdin-filename", ".github/workflows/fixture.yml", "-"],
      { input: projectWorkflow(source), encoding: "utf8" },
    );
  assert.equal(lint(workflow(block())).status, 0);
  assert.notEqual(
    lint(
      workflow(
        block(),
        "    runs-on: ubuntu-latest\n    steps:\n      - run: echo \${{ needs.missing.outputs.value }}\n",
      ),
    ).status,
    0,
  );
  assert.notEqual(
    lint(
      workflow(
        block(),
        "    queue: max\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo fixture\n",
      ),
    ).status,
    0,
  );
  assert.notEqual(
    lint(workflow(block(), "    runs-on: ubuntu-latest\n    steps:\n      - typo: bad\n")).status,
    0,
  );
});

test("driver preserves linter failures and refuses an empty inventory", () => {
  const directory = mkdtempSync(join(tmpdir(), "workflow-lint-"));
  try {
    const file = join(directory, "fixture.yml");
    writeFileSync(file, workflow(block()));
    let calls = 0;
    assert.equal(
      lintWorkflows("actionlint", [file], (_binary, args, options) => {
        calls++;
        assert.deepEqual(args, ["-shellcheck=", "-pyflakes=", "-stdin-filename", file, "-"]);
        assert.doesNotMatch(options.input, /queue:/);
        return { status: 1 };
      }),
      1,
    );
    assert.equal(calls, 1);
    assert.equal(
      lintWorkflows("actionlint", [file], () => ({ status: null })),
      1,
    );
    assert.throws(() => lintWorkflows("actionlint", []), /no workflow/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

// Provenance runs on push and merge_group, where the staging deploy gate needs
// it to succeed, and is skipped on pull_request, where Gitleaks reuse needs a
// metadata-only run (a PR body edit) to show it did not run.
test("release provenance state matches the Gitleaks metadata-reuse rule", () => {
  const read = (name) =>
    parse(readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), "utf8"));
  const { if: condition } = read("release-runner.yml").jobs.provenance;
  assert.equal(condition, "github.event_name != 'pull_request'");
  const script = read("pr-gates.yml").jobs.gitleaks.steps[0].run;
  const rule = script.slice(script.indexOf("def did_not_run"), script.indexOf("def source_scan"));
  assert.match(rule, /def metadata_jobs\(jobs\):/);
  const ran = { conclusion: "success", runner_id: 7, steps: [{ name: "check" }] };
  const job = (name, labels, state = ran) => ({ name, labels, status: "completed", ...state });
  const python = `import json, sys\n${rule}\nprint(metadata_jobs(json.load(sys.stdin)))`;
  const metadata = (state) => {
    const jobs = [job("pr-lint", ["ubuntu-24.04"]), job("gitleaks", ["ubuntu-24.04"])];
    jobs.push(job("release-runner / provenance", ["ubuntu-latest"], state));
    const input = JSON.stringify(jobs);
    return spawnSync("python3", ["-I", "-c", python], { input, encoding: "utf8" }).stdout.trim();
  };
  const skipped = { conclusion: "skipped", runner_id: 0, steps: [] };
  // A same-head body edit is metadata only while provenance stays skipped.
  assert.equal(metadata(skipped), "True");
  assert.equal(metadata(ran), "False");
});
