"use strict";

// Test-only provider boundary. Every gh request is answered from disk; unknown
// commands fail rather than reaching GitHub. The real request builder and local
// git history remain under test. Run/attempt hints select evidence, never authorize it.
const { execFileSync, spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const REPO = "o/r";
const RUN = 700;
const ATTEMPT = 2;
const VERSION = "12345678-1234-4234-8234-123456789abc";
const artifactName = (sha, attempt = ATTEMPT) => `production-promotion-${sha}-${RUN}-${attempt}`;
const SCRIPT = path.resolve(
  process.env.RELEASE_REQUEST || path.join(__dirname, "release-request.cjs"),
);

function zipReceipt(receipt) {
  // ZipInfo supplies a fixed timestamp so repeated reads model one immutable artifact.
  const bytes = execFileSync(
    "python3",
    [
      "-c",
      "import io,sys,zipfile; b=io.BytesIO(); z=zipfile.ZipFile(b,'w'); z.writestr(zipfile.ZipInfo('promotion.json'),sys.stdin.buffer.read()); z.close(); sys.stdout.buffer.write(b.getvalue())",
    ],
    { input: receipt },
  );
  return {
    base64: bytes.toString("base64"),
    digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    size: bytes.length,
  };
}

function fakeGh() {
  const root = process.env.PROOF_FIXTURE;
  const argv = process.argv.slice(3);
  fs.appendFileSync(path.join(root, "calls.jsonl"), `${JSON.stringify(argv)}\n`);
  const statePath = path.join(root, "provider.json");
  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  const fail = (message, status = 1) => {
    process.stderr.write(`${message}\n`);
    process.exit(status);
  };
  const json = (value) => {
    process.stdout.write(JSON.stringify(value));
    process.exit(0);
  };
  if (argv[0] === "api") {
    const endpoint = argv.find((arg) => arg.startsWith("repos/") || arg.startsWith("/repos/"));
    if (!endpoint) fail("fixture: missing API endpoint", 2);
    const url = new URL(endpoint.replace(/^\//, ""), "https://fixture.invalid/");
    const route = url.pathname.slice(1);
    // Evidence lookups are read-only, even though gh -f normally implies POST.
    const fields = argv.flatMap((arg, i) =>
      ["-f", "-F", "--field", "--raw-field"].includes(arg) ? [argv[i + 1]] : [],
    );
    const method =
      argv.indexOf("--method") >= 0
        ? argv[argv.indexOf("--method") + 1]
        : argv.indexOf("-X") >= 0
          ? argv[argv.indexOf("-X") + 1]
          : fields.length
            ? "POST"
            : "GET";
    if (method !== "GET") fail("fixture: mutating API request forbidden", 2);
    for (const field of fields) {
      const equals = field.indexOf("=");
      url.searchParams.set(field.slice(0, equals), field.slice(equals + 1));
    }
    const actionsPrefix = `repos/${REPO}/actions/`;
    if (!route.startsWith(actionsPrefix)) fail(`fixture: unexpected API route ${route}`, 2);
    const action = route.slice(actionsPrefix.length);
    if (state.proofError === "unavailable") fail("gh: Service Unavailable (HTTP 503)");
    if (state.proofError === "forbidden")
      fail("gh: Resource not accessible by integration (HTTP 403)");
    if (state.proofError === "malformed-api") {
      process.stdout.write("{not-json");
      process.exit(0);
    }
    // state.flaky fails the first `times` requests for each distinct request
    // (route and query) whose action contains `match`, then serves valid data.
    // `message` replaces the default HTTP-status stderr, e.g. to model a timeout.
    const flaky = state.flaky;
    if (flaky && (!flaky.match || action.includes(flaky.match))) {
      const seenPath = path.join(root, "flaky-seen.json");
      const seen = fs.existsSync(seenPath) ? JSON.parse(fs.readFileSync(seenPath, "utf8")) : {};
      const key = `${route}${url.search}`;
      seen[key] = (seen[key] || 0) + 1;
      fs.writeFileSync(seenPath, JSON.stringify(seen));
      if (seen[key] <= flaky.times) {
        fail(flaky.message || `gh: transient failure (HTTP ${flaky.status})`);
      }
    }
    if (/\/actions\/(?:workflows\/[^/]+\/)?runs$/.test(route)) {
      const runs = state.runs.filter((run) =>
        [...url.searchParams].every(([key, value]) => {
          if (key === "head_sha") return run.head_sha === value;
          if (key === "branch") return run.head_branch === value;
          if (key === "event") return run.event === value;
          if (key === "status") return run.status === value || run.conclusion === value;
          return true;
        }),
      );
      json({ total_count: runs.length, workflow_runs: runs });
    }
    if (
      route === `repos/${REPO}/actions/workflows/deploy-production.yml` ||
      route === `repos/${REPO}/actions/workflows/17`
    ) {
      json({
        id: 17,
        name: "deploy-production",
        path: ".github/workflows/deploy-production.yml",
        state: "active",
      });
    }
    const selectedAttempt = action.match(/^runs\/([0-9]+)(?:\/attempts\/([0-9]+))?(\/jobs)?$/);
    if (selectedAttempt?.[1] === String(RUN)) {
      const latestAttempt = String(state.latestAttempt);
      const [, , attempt = latestAttempt, jobsRoute] = selectedAttempt;
      const entry =
        attempt === latestAttempt
          ? { run: state.runs[0], jobs: state.jobs }
          : state.previousAttempts[attempt];
      if (entry && jobsRoute) json({ total_count: entry.jobs.length, jobs: entry.jobs });
      if (!entry?.run) fail("gh: Not Found (HTTP 404)");
      json(entry.run);
    }
    if (
      route === `repos/${REPO}/actions/runs/${RUN}/artifacts` ||
      route === `repos/${REPO}/actions/artifacts`
    ) {
      const artifacts = state.artifacts.filter(
        (artifact) =>
          !url.searchParams.has("name") || artifact.name === url.searchParams.get("name"),
      );
      json({ total_count: artifacts.length, artifacts });
    }
    const selectedArtifact = action.match(/^artifacts\/([0-9]+)(\/zip)?$/);
    if (selectedArtifact) {
      const [, artifactId, archiveRoute] = selectedArtifact;
      if (!archiveRoute) {
        const artifact = state.artifacts.find(({ id }) => String(id) === artifactId);
        if (!artifact) fail("gh: Not Found (HTTP 404)");
        json(artifact);
      }
      if (state.proofError === "download") fail("gh: Service Unavailable (HTTP 503)");
      const archive = state.archives[artifactId];
      if (!archive) fail("gh: Not Found (HTTP 404)");
      process.stdout.write(Buffer.from(archive.base64, "base64"));
      process.exit(0);
    }
    fail(`fixture: unexpected API route ${route}`, 2);
  }
  fail(`fixture: unexpected gh command ${JSON.stringify(argv)}`, 2);
}

function fixture(t) {
  const parent =
    process.env.PAPERCLIP_RUN_SCRATCH_DIR || process.env.PAPERCLIP_SCRATCH_DIR || os.tmpdir();
  const root = fs.mkdtempSync(path.join(parent, "release-proof-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // Local setup/helpers need no broker capability or host Git configuration.
  // Keep PATH intact so managed launchers retain their normal policy boundary.
  const gitEnv = {
    PATH: process.env.PATH,
    HOME: root,
    TMPDIR: root,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
  const git = (...args) =>
    execFileSync(
      "git",
      [
        "-c",
        "credential.helper=",
        "-c",
        "core.askPass=",
        "-c",
        "core.hooksPath=/dev/null",
        "-C",
        root,
        ...args,
      ],
      { encoding: "utf8", env: gitEnv },
    ).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.email", "fixture@example.invalid");
  git("config", "user.name", "Fixture");
  git("commit", "-q", "--allow-empty", "-m", "chore: release baseline");
  git("tag", "v0.8.0");
  const commit = (subject) => {
    git("commit", "-q", "--allow-empty", "-m", subject);
    const sha = git("rev-parse", "HEAD");
    git("update-ref", "refs/remotes/origin/main", sha);
    return sha;
  };
  const historical = commit("feat: historical release");
  git("tag", "v0.9.0");
  commit("feat: newest tagged release");
  git("tag", "v0.10.0");
  const sha = commit("fix: promoted candidate");
  const run = {
    id: RUN,
    run_attempt: ATTEMPT,
    workflow_id: 17,
    name: "deploy-production",
    path: ".github/workflows/deploy-production.yml",
    event: "workflow_dispatch",
    head_branch: "main",
    head_sha: sha,
    status: "completed",
    conclusion: "failure",
    repository: { id: 100, full_name: REPO },
    head_repository: { id: 100, full_name: REPO },
    html_url: `https://github.com/${REPO}/actions/runs/${RUN}`,
  };
  const success = (name, number) => ({ name, number, status: "completed", conclusion: "success" });
  const state = {
    runs: [run],
    latestAttempt: ATTEMPT,
    previousAttempts: {},
    jobs: [
      {
        id: 701,
        run_id: RUN,
        run_attempt: ATTEMPT,
        name: "deploy-production",
        status: "completed",
        conclusion: "success",
        steps: [
          success("Gradual promotion 5-50-100 with automatic rollback", 7),
          success("Verify public routes on the promoted version", 8),
          success("Record successful production promotion", 9),
          success("Upload production promotion proof", 10),
        ],
      },
      {
        id: 702,
        run_id: RUN,
        run_attempt: ATTEMPT,
        name: "release / tag-release",
        status: "completed",
        conclusion: "failure",
        steps: [],
      },
    ],
    artifacts: [
      {
        id: 800,
        name: artifactName(sha),
        expired: false,
        workflow_run: {
          id: RUN,
          repository_id: 100,
          head_repository_id: 100,
          head_branch: "main",
          head_sha: sha,
        },
      },
    ],
    receipt: {
      schema: 1,
      repository: REPO,
      workflow: ".github/workflows/deploy-production.yml",
      job: "deploy-production",
      sha,
      promoted_version_id: VERSION,
      run_id: String(RUN),
      run_attempt: String(ATTEMPT),
    },
    additionalReceipts: {},
  };
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(bin, "gh"),
    `#!/bin/sh\nexec "${process.execPath}" "${__filename}" --fake-gh "$@"\n`,
    { mode: 0o755 },
  );
  for (const command of ["curl", "wget", "wrangler", "npx", "npm"]) {
    fs.writeFileSync(
      path.join(bin, command),
      '#!/bin/sh\nprintf "%s\\n" "acceptance forbids network or deploy commands" >&2\nexit 2\n',
      { mode: 0o755 },
    );
  }
  const callsFile = path.join(root, "calls.jsonl");
  const provider = path.join(root, "provider.json");
  // No inherited tokens, database URLs or provider configuration. The publisher
  // can only read fixtures. Native network attempts are errors, not real probes.
  const guard = path.join(root, "no-network.cjs");
  fs.writeFileSync(
    guard,
    'const deny=()=>{throw new Error("acceptance forbids network")}; globalThis.fetch=deny; for(const m of ["http","https"]){const a=require("node:"+m);a.request=deny;a.get=deny;} require("node:net").Socket.prototype.connect=deny;',
  );
  const environment = ({ workflowCall = false, hints = true, extraEnv = {} } = {}) => ({
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    HOME: root,
    TMPDIR: root,
    NODE_OPTIONS: `--require=${guard}`,
    PROOF_FIXTURE: root,
    GH_REPO: REPO,
    GITHUB_REPOSITORY: REPO,
    GITHUB_REPOSITORY_ID: "100",
    GITHUB_SERVER_URL: "https://github.com",
    GITHUB_API_URL: "https://api.github.com",
    GITHUB_EVENT_NAME: workflowCall ? "workflow_run" : "workflow_dispatch",
    GITHUB_WORKFLOW_REF: `${REPO}/.github/workflows/${workflowCall ? "deploy-production" : "release"}.yml@refs/heads/main`,
    GITHUB_RUN_ID: workflowCall ? String(RUN) : "900",
    GITHUB_RUN_ATTEMPT: workflowCall ? String(ATTEMPT) : "1",
    GITHUB_SHA: sha,
    GITHUB_REF: "refs/heads/main",
    RELEASE_SHA: sha,
    GITHUB_OUTPUT: path.join(root, "output"),
    RUNNER_TEMP: root,
    ...(hints ? { PROMOTION_RUN_ID: String(RUN), PROMOTION_RUN_ATTEMPT: String(ATTEMPT) } : {}),
    ...extraEnv,
  });
  let archiveDigests;
  const runPublisher = (options = {}) => {
    if (options.save !== false) {
      const archives = Object.fromEntries(
        Object.entries(state.additionalReceipts).map(([id, receipt]) => [
          id,
          zipReceipt(JSON.stringify(receipt)),
        ]),
      );
      archives[800] = zipReceipt(state.receiptText ?? JSON.stringify(state.receipt));
      archiveDigests = Object.fromEntries(
        Object.entries(archives).map(([id, archive]) => [id, archive.digest]),
      );
      const { artifactDigest = archives[800].digest } = options;
      const artifacts = state.artifacts.map((artifact) => {
        const archive = archives[artifact.id];
        if (!archive) return artifact;
        return {
          ...artifact,
          digest: artifact.id === 800 ? (artifactDigest ?? undefined) : archive.digest,
          size_in_bytes: archive.size,
        };
      });
      fs.writeFileSync(provider, JSON.stringify({ ...state, artifacts, archives }));
    }
    fs.writeFileSync(callsFile, "");
    fs.rmSync(path.join(root, "flaky-seen.json"), { force: true });
    const output = path.join(root, "output");
    fs.writeFileSync(output, "");
    const result = spawnSync(process.execPath, ["--require", guard, SCRIPT], {
      cwd: root,
      encoding: "utf8",
      timeout: 20_000,
      env: environment(options),
    });
    const calls = fs
      .readFileSync(callsFile, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const text = fs.readFileSync(output, "utf8");
    const line = /^request=(.*)$/m.exec(text);
    return {
      ...result,
      archiveDigests,
      calls,
      output: text,
      request: line ? JSON.parse(line[1]) : null,
    };
  };
  return { root, git, sha, historical, state, run: runPublisher, commit, environment };
}

if (process.argv[2] === "--fake-gh") fakeGh();
module.exports = { fixture, REPO, RUN, ATTEMPT, VERSION, artifactName };
