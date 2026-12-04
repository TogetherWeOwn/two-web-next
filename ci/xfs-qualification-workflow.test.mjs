import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const workflow = parse(
  readFileSync(new URL("../.github/workflows/xfs-qualification.yml", import.meta.url), "utf8"),
);
const { steps } = workflow.jobs["kit-fatal-proof"];

test("ready PRs keep the route proof, nightly and release dispatch keep every proof", () => {
  const { on, jobs } = workflow;
  assert.deepEqual(on.pull_request.types, [
    "opened",
    "synchronize",
    "reopened",
    "ready_for_review",
  ]);
  for (const path of ["web/**", "src/**", "ci/parity/**", "ci/fixtures/kit-*"]) {
    assert.ok(on.pull_request.paths.includes(path), `${path} still starts the route proof`);
  }
  assert.equal(on.schedule.length, 1);
  assert.match(on.schedule[0].cron, /^\d+ \d+ \* \* \*$/);
  assert.equal(on.workflow_dispatch.inputs.qualify_cutover.type, "boolean");
  assert.deepEqual(on.workflow_dispatch.inputs.cutover_profile.options, [
    "all-off",
    "ember",
    "admin",
    "auth",
    "catalog",
  ]);
  const ready = "github.event.pull_request.draft == false";
  const normalProofs = "(!inputs.about_edge_build || inputs.qualify_cutover)";
  const about = jobs["about-edge-build"];
  assert.equal(on.workflow_dispatch.inputs.about_edge_build.default, false);
  assert.equal(
    about.if,
    "github.event_name == 'workflow_dispatch' && inputs.about_edge_build && !inputs.qualify_cutover",
  );
  assert.equal(about.environment, undefined, "About builds have no staging credentials");
  assert.equal(jobs.scope.if, `github.event_name == 'pull_request' && ${ready}`);
  assert.equal(
    jobs["kit-fatal-proof"].if,
    `\${{ ${normalProofs} && (github.event_name != 'pull_request' || ${ready}) }}`,
  );
  assert.equal(jobs["kit-fatal-proof"].needs, undefined, "the route proof never waits on scope");
  assert.equal(jobs.fixture.needs, "scope");
  assert.equal(
    jobs.fixture.if,
    `\${{ !cancelled() && ${normalProofs} && (github.event_name != 'pull_request' || (${ready} && (needs.scope.result != 'success' || needs.scope.outputs.xfs_fixture != 'false'))) }}`,
    "a ready PR skips the mount fixture only on an explicit false from a successful scope",
  );
  assert.equal(jobs["isolated-cutover"].needs, "kit-fatal-proof");
  assert.match(jobs["isolated-cutover"].if, /inputs\.qualify_cutover/);
});

test("the scope job selects the mount and socket proofs from the event's diff and fails open", (t) => {
  const job = workflow.jobs.scope;
  assert.equal(job.permissions, undefined, "scope runs with the workflow's contents: read only");
  assert.equal(job.steps.length, 2);
  const [checkout, select] = job.steps;
  assert.equal(checkout.with.ref, "${{ github.event.pull_request.head.sha }}");
  assert.equal(checkout.with["fetch-depth"], 0);
  assert.equal(checkout.with["persist-credentials"], false);
  assert.equal(select.env.BASE_SHA, "${{ github.event.pull_request.base.sha }}");
  assert.equal(select.env.HEAD_SHA, "${{ github.event.pull_request.head.sha }}");

  const temp = mkdtempSync(join(tmpdir(), "xfs-qualification-scope-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const repo = join(temp, "repo");
  const run = (cwd, command, ...args) => {
    const result = spawnSync(command, args, { cwd, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const git = (...args) =>
    run(
      repo,
      "git",
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "-c",
      "commit.gpgsign=false",
      ...args,
    );
  // A shared clone keeps the real import graph. The scope script under test
  // is this working copy's.
  const source = fileURLToPath(new URL("..", import.meta.url));
  run(temp, "git", "clone", "-q", "--shared", "--no-checkout", source, repo);
  git("checkout", "-q", "--detach", run(source, "git", "rev-parse", "HEAD"));
  const script = "ci/xfs-qualification-scope.mjs";
  writeFileSync(join(repo, script), readFileSync(join(source, script)));
  git("add", script);
  git("commit", "-q", "--allow-empty", "-m", "base");
  const base = git("rev-parse", "HEAD");
  // main moves on with a socket change that the PR does not carry.
  git("checkout", "-q", "-B", "main", base);
  writeFileSync(join(repo, "src/live/main-only.ts"), "export {};\n");
  git("add", "-A");
  git("commit", "-qm", "main");
  const main = git("rev-parse", "HEAD");

  const failingNode = join(temp, "bin");
  mkdirSync(failingNode);
  writeFileSync(join(failingNode, "node"), "#!/bin/sh\nexit 3\n", { mode: 0o755 });
  const scope = (baseSha, headSha, path = process.env.PATH) => {
    const output = join(temp, "output");
    writeFileSync(output, "");
    const result = spawnSync("bash", ["--noprofile", "--norc", "-c", select.run], {
      cwd: repo,
      encoding: "utf8",
      env: {
        PATH: path,
        RUNNER_TEMP: temp,
        GITHUB_OUTPUT: output,
        BASE_SHA: baseSha,
        HEAD_SHA: headSha,
      },
    });
    assert.equal(result.status, 0, result.stderr);
    return readFileSync(output, "utf8").trim();
  };
  const none = "xfs_fixture=false\nlive_socket=false";
  const live = "xfs_fixture=false\nlive_socket=true";
  const every = "xfs_fixture=true\nlive_socket=true";
  for (const [file, expected, target] of [
    ["docs/kit-route-map.md", none],
    ["web/src/routes/admin/+page.svelte", none],
    ["src/admin/routes.tsx", none],
    ["src/live/sockets.ts", live],
    ["src/live/new\nline.ts", live],
    ["src/kit-worker-facade.ts", live],
    ["src/session-cookie.ts", live],
    ["lib/loopback-hosts.mjs", live],
    ["ci/fixtures/kit-worker-lifecycle.mjs", live],
    ["ci/fixtures/kit-live-source.mjs", live],
    ["web/vite.config.ts", live],
    ["tsconfig.json", live],
    ["drizzle.config.ts", live],
    ["src/live/wire.ts", live, "docs/wire.md"],
    ["ci/kit-live-socket.mjs", live, "-"],
    ["src/session-cookie.ts", live, "-"],
    ["ci/fixtures/kit-live-frames.json", live, "-"],
    // A surviving .js fallback must not hide the deleted .ts it shadowed.
    ["src/session-cookie.ts", live, "shadow"],
    // A directory where a module was must not abort the walk.
    ["src/session-cookie.ts", live, "dir"],
    ["web/scripts/kit-lock.mjs", every],
    [script, every],
    [".github/workflows/xfs-qualification.yml", every],
  ]) {
    git("checkout", "-q", "--detach", base);
    let eventBase = main;
    if (target === "shadow") {
      writeFileSync(join(repo, file.replace(/\.ts$/, ".js")), "export {};\n");
      git("add", "-A");
      git("commit", "-qm", "fallback");
      eventBase = git("rev-parse", "HEAD");
    }
    if (target === "-" || target === "shadow") {
      git("rm", "-q", file);
    } else if (target === "dir") {
      git("rm", "-q", file);
      mkdirSync(join(repo, file));
      writeFileSync(join(repo, file, "index.ts"), "export {};\n");
    } else if (target) {
      git("mv", file, target);
    } else {
      mkdirSync(dirname(join(repo, file)), { recursive: true });
      writeFileSync(join(repo, file), "// changed\n", { flag: "a" });
    }
    git("add", "-A");
    git("commit", "-qm", "head");
    const head = git("rev-parse", "HEAD");
    const label = JSON.stringify([file, target]);
    // The event's base is the newer main; base...head is still the PR's own diff.
    assert.equal(scope(eventBase, head), expected, label);
    assert.equal(scope("0".repeat(40), head), every, `${label} with an unknown base`);
    assert.equal(
      scope(eventBase, head, `${failingNode}:${process.env.PATH}`),
      every,
      `${label} failing`,
    );
  }
});

test("installed XFS and Postgres teardown precede browser screenshot retention", (t) => {
  const installed = steps.find((step) => step.id === "installed");
  const parity = steps.find((step) => step.id === "production-parity");
  const postgres = steps.find((step) => step.name === "Verify loopback Postgres stopped");
  const screenshots = steps.find(
    (step) => step.name === "Retain installed Kit public voice screenshots",
  );
  assert.ok(installed && parity && postgres && screenshots, "all proof steps are present");
  assert.ok(steps.indexOf(installed) < steps.indexOf(parity), "installed proof precedes parity");
  assert.ok(steps.indexOf(parity) < steps.indexOf(postgres), "parity precedes service stop");
  assert.ok(
    steps.indexOf(postgres) < steps.indexOf(screenshots),
    "service stop precedes screenshot upload",
  );
  assert.equal(postgres.if, "always()");
  assert.equal(postgres.env.POSTGRES_CONTAINER, "${{ job.services.postgres.id }}");

  const scratch = mkdtempSync(join(tmpdir(), "xfs-qualification-workflow-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  assert.equal(installed.shell, "bash");
  const stub = `
bash() {
  if [[ "$1:$2:$3" != 'ci/xfs-qualification-fixture.sh:bash:ci/kit-worker-installed-output.sh' ]]; then
    return 99
  fi
  shift 3
  test "$*" = "$EXPECTED_ARGUMENTS" || return 99
  printf '%s\\n' 'PASS installed fixture case'
  if [[ "$CLEANUP" == yes ]]; then
    printf '%s\\n' 'Fixture mounts and backing file removed'
  fi
  return "$PROOF_STATUS"
}
`;
  for (const [event, cleanup, proofStatus, expected] of [
    ["pull_request", "yes", "0", 0],
    ["workflow_dispatch", "yes", "0", 0],
    ["schedule", "yes", "0", 0],
    ["pull_request", "yes", "42", 42],
    ["pull_request", "no", "0", 1],
  ]) {
    const result = spawnSync(
      "bash",
      ["--noprofile", "--norc", "-eo", "pipefail", "-c", stub + installed.run],
      {
        cwd: scratch,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          RUNNER_TEMP: scratch,
          GITHUB_EVENT_NAME: event,
          EXPECTED_ARGUMENTS: event === "workflow_dispatch" ? "" : "--public-voice-browser",
          CLEANUP: cleanup,
          PROOF_STATUS: proofStatus,
        },
      },
    );
    assert.ifError(result.error);
    assert.match(result.stdout, /PASS installed fixture case/);
    assert.equal(result.status, expected, `${event}, cleanup=${cleanup}, proof=${proofStatus}`);
  }

  assert.equal(postgres.shell, "bash");
  const dockerStub = `
docker() {
  case "$*" in
    'stop fixture-postgres') return "$STOP_STATUS" ;;
    'inspect --format {{.State.Running}} fixture-postgres') printf '%s\\n' "$RUNNING" ;;
    *) return 99 ;;
  esac
}
`;
  for (const [stopStatus, running, expected] of [
    ["0", "false", 0],
    ["42", "false", 42],
    ["0", "true", 1],
  ]) {
    const result = spawnSync(
      "bash",
      ["--noprofile", "--norc", "-eo", "pipefail", "-c", dockerStub + postgres.run],
      {
        cwd: scratch,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          POSTGRES_CONTAINER: "fixture-postgres",
          STOP_STATUS: stopStatus,
          RUNNING: running,
        },
      },
    );
    assert.ifError(result.error);
    assert.equal(result.status, expected, `docker stop=${stopStatus}, running=${running}`);
    assert.equal(result.stdout.includes("Disposable Postgres stopped"), expected === 0);
  }
});
