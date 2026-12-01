import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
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
  ]);
  const ready = "github.event.pull_request.draft == false";
  assert.equal(jobs.scope.if, `github.event_name == 'pull_request' && ${ready}`);
  assert.equal(jobs["kit-fatal-proof"].if, `github.event_name != 'pull_request' || ${ready}`);
  assert.equal(jobs["kit-fatal-proof"].needs, undefined, "the route proof never waits on scope");
  assert.equal(jobs.fixture.needs, "scope");
  assert.match(
    jobs.fixture.if,
    /github\.event_name != 'pull_request' \|\| needs\.scope\.outputs\.xfs_fixture == 'true'/,
  );
  assert.equal(jobs["isolated-cutover"].needs, "kit-fatal-proof");
  assert.match(jobs["isolated-cutover"].if, /inputs\.qualify_cutover/);
});

test("the scope job selects the mount and socket proofs from the merge diff and fails open", (t) => {
  const run = workflow.jobs.scope.steps.find((step) => step.id === "scope").run;
  const repo = mkdtempSync(join(tmpdir(), "xfs-qualification-scope-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => {
    const result = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      cwd: repo,
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const write = (file, text) => {
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    writeFileSync(join(repo, file), text);
  };
  git("init", "-q", "-b", "main");
  write(
    "ci/xfs-qualification-scope.mjs",
    readFileSync(new URL("./xfs-qualification-scope.mjs", import.meta.url)),
  );
  write("src/kit-worker-facade.ts", 'import { protect } from "./kit-worker-response";\n');
  write("src/kit-worker-response.ts", "export const protect = 1;\n");
  write("src/http/unrelated.ts", "export {};\n");
  git("add", ".");
  git("commit", "-qm", "base");
  const failingNode = mkdtempSync(join(tmpdir(), "xfs-qualification-node-"));
  t.after(() => rmSync(failingNode, { recursive: true, force: true }));
  writeFileSync(join(failingNode, "node"), "#!/bin/sh\nexit 3\n", { mode: 0o755 });
  const every = "xfs_fixture=true\nlive_socket=true";
  for (const [file, expected] of [
    ["docs/kit-route-map.md", "xfs_fixture=false\nlive_socket=false"],
    ["web/src/routes/admin/+page.svelte", "xfs_fixture=false\nlive_socket=false"],
    ["src/http/unrelated.ts", "xfs_fixture=false\nlive_socket=false"],
    ["src/live/sockets.ts", "xfs_fixture=false\nlive_socket=true"],
    ["src/live/new\nline.ts", "xfs_fixture=false\nlive_socket=true"],
    ["src/kit-worker-facade.ts", "xfs_fixture=false\nlive_socket=true"],
    ["src/kit-worker-response.ts", "xfs_fixture=false\nlive_socket=true"],
    ["web/scripts/kit-lock.mjs", every],
    ["ci/xfs-qualification-scope.mjs", every],
    [".github/workflows/xfs-qualification.yml", every],
  ]) {
    git("checkout", "-q", "-B", "head", "main");
    const path = join(repo, file);
    write(file, `${existsSync(path) ? readFileSync(path, "utf8") : ""}// ${file}\n`);
    git("add", ".");
    git("commit", "-qm", "head");
    const head = git("rev-parse", "HEAD");
    git("checkout", "-q", "--detach", "main");
    git("merge", "-q", "--no-ff", "-m", "merge", head);
    for (const [headSha, path, want] of [
      [head, process.env.PATH, expected],
      ["0".repeat(40), process.env.PATH, every],
      [head, `${failingNode}:${process.env.PATH}`, every],
    ]) {
      const output = join(repo, ".output");
      writeFileSync(output, "");
      const result = spawnSync("bash", ["--noprofile", "--norc", "-c", run], {
        cwd: repo,
        encoding: "utf8",
        env: { PATH: path, HEAD_SHA: headSha, GITHUB_OUTPUT: output },
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(
        readFileSync(output, "utf8").trim(),
        want,
        `${JSON.stringify(file)} ${headSha} ${path === process.env.PATH ? "" : "failing node"}`,
      );
    }
    git("checkout", "-q", "main");
    git("branch", "-qD", "head");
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
