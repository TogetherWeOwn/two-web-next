import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { IGDB_JOBS_SECRETS, REQUIRED_JOBS_SECRETS } from "../check-jobs-secrets.mjs";
import { JOBS_SCRIPT, WEB_SCRIPT, readExpectedTopology } from "../check-production-triggers.mjs";
import { readWranglerConfig } from "../wrangler-config.mjs";

export const previous = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";
export const candidate = "bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb";
export const previousSha = "a".repeat(40);
const candidateSha = "b".repeat(40);
const config = (path) => readWranglerConfig(readFileSync(new URL(path, import.meta.url), "utf8"));
const expected = readExpectedTopology({
  webConfig: config("../../wrangler.jsonc"),
  jobsConfig: config("../../wrangler.jobs.jsonc"),
});

export function jobsReleaseFixture(
  directory,
  { secrets = [...REQUIRED_JOBS_SECRETS, ...IGDB_JOBS_SECRETS], servingSecrets = [] } = {},
) {
  const calls = [];
  const previousBindings = [...secrets, ...servingSecrets];
  let candidateBindings = previousBindings;
  const receipt = join(directory, "upload.jsonl");
  const env = {
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REPOSITORY: "TogetherWeOwn/two-web-next",
    GITHUB_TOKEN: "fixture-token",
    CLOUDFLARE_ACCOUNT_ID: "fixture-account",
    CLOUDFLARE_API_TOKEN: "fixture-token",
    DEPLOY_SHA: candidateSha,
    WRANGLER_OUTPUT_FILE_PATH: receipt,
  };
  const allocations = [];
  const allocate = (id) =>
    allocations.unshift({
      created_on: new Date(allocations.length * 1000).toISOString(),
      versions: [{ version_id: id, percentage: 100 }],
    });
  allocate(previous);

  // The fake CLI writes to the receipt whenever the variable is present,
  // even when a command only reads metadata, matching Wrangler's behavior.
  const execute = (_profile, [group, action, id, ...args], subprocessEnv) => {
    if (subprocessEnv.GITHUB_TOKEN) throw new Error("GitHub credential reached the fixture CLI");
    if (subprocessEnv.JOBS_GDA_CONFIG) throw new Error("GDA configuration reached the fixture CLI");
    calls.push(`${group} ${action}`);
    const output = subprocessEnv.WRANGLER_OUTPUT_FILE_PATH;
    if (output) appendFileSync(output, '{"type":"wrangler-session"}\n');
    switch (`${group} ${action}`) {
      case "deployments list":
        return JSON.stringify(allocations);
      case "versions view":
        return JSON.stringify({
          id,
          annotations: { "workers/tag": id === candidate ? candidateSha : previousSha },
          resources: {
            bindings: (id === candidate ? candidateBindings : previousBindings).map((name) => ({
              name,
              type: "secret_text",
            })),
          },
        });
      case "versions upload": {
        const index = args.indexOf("--secrets-file");
        const uploaded = index === -1 ? {} : JSON.parse(readFileSync(args[index + 1], "utf8"));
        candidateBindings = [...new Set([...previousBindings, ...Object.keys(uploaded)])];
        appendFileSync(
          output,
          `${JSON.stringify({
            type: "version-upload",
            version: 1,
            worker_name: JOBS_SCRIPT,
            wrangler_environment: "production",
            version_id: candidate,
          })}\n`,
        );
        return "";
      }
      case "versions deploy":
        if (!id.endsWith("@100%")) throw new Error("Fixture expected a full allocation");
        allocate(id.slice(0, -"@100%".length));
        return "";
      default:
        throw new Error(`Unknown fixture command ${group} ${action}`);
    }
  };

  const providerResponse = (result) => Response.json({ success: true, result });
  const fetchImpl = async (input) => {
    const { pathname } = new URL(input);
    if (pathname === "/up") {
      calls.push("readiness");
      return Response.json({ db: "ok", pending_migrations: 0, migration_ledger: [] });
    }
    if (pathname.includes("/compare/")) {
      return Response.json({
        status: "ahead",
        ahead_by: 1,
        behind_by: 0,
        total_commits: 1,
        base_commit: { sha: previousSha },
        merge_base_commit: { sha: previousSha },
      });
    }
    if (pathname.endsWith("/_journal.json")) {
      return Response.json({
        encoding: "base64",
        content: Buffer.from('{"entries":[]}').toString("base64"),
      });
    }
    if (pathname.endsWith(`/scripts/${WEB_SCRIPT}/schedules`)) {
      calls.push("topology");
      return providerResponse({ schedules: [] });
    }
    if (pathname.endsWith(`/scripts/${JOBS_SCRIPT}/schedules`)) {
      return providerResponse({
        schedules: expected.scripts[JOBS_SCRIPT].crons.map((cron) => ({ cron })),
      });
    }
    if (pathname.endsWith("/queues")) {
      return providerResponse(
        Object.keys(expected.queues).map((name) => ({
          name,
          id: name,
          settings: { delivery_paused: false },
        })),
      );
    }
    const queue = pathname.split("/").at(-2);
    if (pathname.endsWith("/consumers") && expected.queues[queue]) {
      return providerResponse([{ script: JOBS_SCRIPT, settings: expected.queues[queue].settings }]);
    }
    throw new Error(`Unexpected fixture request ${pathname}`);
  };
  return { calls, env, receipt, execute, fetchImpl };
}
