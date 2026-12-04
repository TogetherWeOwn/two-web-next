import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const repository = "TogetherWeOwn/two-web-next";
const api = `https://api.github.com/repos/${repository}/actions`;
const day = 24 * 60 * 60 * 1000;
const pageSize = 100;

function positiveInt(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function eligibleAttempt(run) {
  return (
    run?.path === ".github/workflows/ci.yml" &&
    run.status === "completed" &&
    run.conclusion === "success" &&
    run.repository?.full_name === repository &&
    run.head_repository?.full_name === repository &&
    positiveInt(run.repository.id) &&
    run.head_repository.id === run.repository.id &&
    positiveInt(run.id) &&
    positiveInt(run.run_attempt) &&
    typeof run.head_sha === "string" &&
    /^[0-9a-f]{40}$/.test(run.head_sha) &&
    ((["push", "schedule"].includes(run.event) && run.head_branch === "main") ||
      (run.event === "merge_group" &&
        typeof run.head_branch === "string" &&
        run.head_branch.startsWith("gh-readonly-queue/main/")))
  );
}

function eligibleArtifact(artifact, attempt, names, now) {
  const uploaded = Date.parse(artifact?.created_at);
  const started = Date.parse(attempt.run_started_at);
  const owner = artifact?.workflow_run;
  return (
    positiveInt(artifact?.id) &&
    artifact.expired === false &&
    names.has(artifact.name) &&
    owner?.id === attempt.id &&
    owner.head_sha === attempt.head_sha &&
    owner.repository_id === attempt.repository.id &&
    owner.head_repository_id === attempt.head_repository.id &&
    uploaded >= started &&
    uploaded <= now
  );
}

async function* pages(request, path, key, filters = {}) {
  for (let page = 1; page <= 10; page++) {
    const query = new URLSearchParams({ ...filters, per_page: pageSize, page });
    const response = await request("GET", `${path}?${query}`);
    const items = response?.[key];
    if (!Array.isArray(items)) throw new Error(`Invalid ${key} API response`);
    yield* items;
    if (items.length < pageSize || response.total_count === page * pageSize) return;
  }
  throw new Error(`Too many ${key} to list in one cleanup run`);
}

export async function cleanArtifacts({
  eventName,
  event,
  request,
  apply = false,
  now = Date.now(),
  log = console.log,
}) {
  let runs;
  if (eventName === "workflow_run" && event?.action === "completed") {
    runs = [event.workflow_run];
  } else if (eventName === "schedule") {
    const from = new Date(now - 3 * day).toISOString();
    const until = new Date(now - day).toISOString();
    runs = pages(request, "/workflows/ci.yml/runs", "workflow_runs", {
      status: "success",
      created: `${from}..${until}`,
    });
  } else {
    throw new Error("Unsupported artifact cleanup event");
  }

  for await (const run of runs) {
    if (!eligibleAttempt(run)) continue;
    const runPath = `/runs/${run.id}`;
    // The artifact listing is run-wide. Confirm the attempt independently and
    // use exact attempt-specific names so a partial rerun cannot qualify an
    // artifact inherited from an earlier failed attempt.
    const attempt = await request("GET", `${runPath}/attempts/${run.run_attempt}`);
    if (
      !eligibleAttempt(attempt) ||
      attempt.id !== run.id ||
      attempt.run_attempt !== run.run_attempt ||
      attempt.head_sha !== run.head_sha ||
      attempt.event !== run.event ||
      attempt.head_branch !== run.head_branch
    )
      continue;

    const number = attempt.run_attempt;
    const names = new Set([
      `kit-lifeline-${attempt.head_sha}-${number}`,
      `coverage-${attempt.head_sha}-${number}`,
      `kit-profile-write-${number}`,
      `worker-startup-local-clean-${number}`,
    ]);
    for await (const artifact of pages(request, `${runPath}/artifacts`, "artifacts")) {
      if (!eligibleArtifact(artifact, attempt, names, now)) continue;
      const due = Date.parse(artifact.created_at) <= now - day;
      const description = `${artifact.name} (${artifact.id}, CI run ${attempt.id} attempt ${number})`;
      if (due && apply) {
        await request("DELETE", `/artifacts/${artifact.id}`);
        log(`Expired ${description}`);
      } else {
        log(`${due ? "Dry run: would expire" : "Still within the first day:"} ${description}`);
      }
    }
  }
}

async function main() {
  const {
    GH_TOKEN: token,
    GITHUB_EVENT_NAME: eventName,
    GITHUB_EVENT_PATH: eventPath,
  } = process.env;
  if (!token || process.env.GITHUB_REPOSITORY !== repository)
    throw new Error("Missing cleanup context");
  const event = JSON.parse(readFileSync(eventPath, "utf8"));
  const apply = process.env.CI_ARTIFACT_CLEANUP_DELETE === "true";
  console.log(apply ? "CI artifact cleanup enabled" : "CI artifact cleanup dry run");
  await cleanArtifacts({
    eventName,
    event,
    apply,
    async request(method, path) {
      const response = await fetch(`${api}${path}`, {
        method,
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "X-GitHub-Api-Version": "2022-11-28",
        },
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
      if (method === "DELETE" && response.status === 404) return;
      if (!response.ok) throw new Error(`${method} ${path}: HTTP ${response.status}`);
      if (method === "GET") return response.json();
    },
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
