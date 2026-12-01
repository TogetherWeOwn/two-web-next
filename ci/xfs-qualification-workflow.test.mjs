import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

test("the scope job selects the mount and socket proofs from the PR's files and fails open", (t) => {
  const job = workflow.jobs.scope;
  assert.deepEqual(job.permissions, { contents: "read", "pull-requests": "read" });
  const [checkout, listing, select] = job.steps;
  assert.equal(checkout.with.ref, "${{ github.event.pull_request.head.sha }}");
  assert.equal(checkout.with["persist-credentials"], false);
  assert.equal(listing.env.GH_TOKEN, "${{ github.token }}");
  assert.equal(select.env.GH_TOKEN, undefined, "repository code runs without the token");
  const temp = mkdtempSync(join(tmpdir(), "xfs-qualification-scope-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const repo = fileURLToPath(new URL("..", import.meta.url));
  const scope = (pages, changedFiles) => {
    const listingPath = join(temp, "pr-files.json");
    rmSync(listingPath, { force: true });
    if (pages) writeFileSync(listingPath, JSON.stringify(pages));
    const output = join(temp, "output");
    writeFileSync(output, "");
    const result = spawnSync("bash", ["--noprofile", "--norc", "-c", select.run], {
      cwd: repo,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        RUNNER_TEMP: temp,
        GITHUB_OUTPUT: output,
        CHANGED_FILES: String(changedFiles),
      },
    });
    assert.equal(result.status, 0, result.stderr);
    return readFileSync(output, "utf8").trim();
  };
  const none = "xfs_fixture=false\nlive_socket=false";
  const live = "xfs_fixture=false\nlive_socket=true";
  const every = "xfs_fixture=true\nlive_socket=true";
  for (const [file, expected] of [
    [{ filename: "docs/kit-route-map.md" }, none],
    [{ filename: "web/src/routes/admin/+page.svelte" }, none],
    [{ filename: "src/admin/routes.tsx" }, none],
    [{ filename: "src/live/sockets.ts" }, live],
    [{ filename: "src/live/new\nline.ts" }, live],
    [{ filename: "src/kit-worker-facade.ts" }, live],
    [{ filename: "src/session-cookie.ts" }, live],
    [{ filename: "lib/loopback-hosts.mjs" }, live],
    [{ filename: "ci/fixtures/kit-worker-lifecycle.mjs" }, live],
    [{ filename: "web/vite.config.ts" }, live],
    [{ filename: "drizzle.config.ts" }, live],
    [{ filename: "docs/old-socket.md", previous_filename: "src/live/old.ts" }, live],
    [{ filename: "web/scripts/kit-lock.mjs" }, every],
    [{ filename: "ci/xfs-qualification-scope.mjs" }, every],
    [{ filename: ".github/workflows/xfs-qualification.yml" }, every],
  ]) {
    const pages = [[{ filename: "README.md" }], [file]];
    assert.equal(scope(pages, 2), expected, JSON.stringify(file));
  }
  const docs = [[{ filename: "README.md" }]];
  assert.equal(scope(docs, 1), none);
  assert.equal(scope(docs, 2), every, "an incomplete listing selects every proof");
  assert.equal(scope(docs, ""), every, "a missing count selects every proof");
  assert.equal(scope(undefined, 1), every, "a failed listing selects every proof");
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
