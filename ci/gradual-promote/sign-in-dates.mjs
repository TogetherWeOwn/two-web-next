// Keeps a deploy, and the rollback it does on its own, from starting to record
// sign-in dates before members had the notice (docs/operations/03_release.md).
// A failed promotion restores the version it replaced, so:
//   - a build that records nothing may only replace a version that records
//     nothing. Its rollback then cannot start recording again,
//   - a build that records may only replace one that records, or the deployment
//     Release Reviewer cleared after the whole notice order.
//
//   node ci/gradual-promote/sign-in-dates.mjs allow [serving version]
//   node ci/gradual-promote/sign-in-dates.mjs ours <previous> <new> [percentage of new]
//
// `ours` exits 3 if someone else moved traffic during the run.
// Read-only GETs with the deploy step's token. Prints version and deployment ids.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { read, Refusal } from "../check-retention-off.mjs";
import { liveDeployment } from "../rollback-target.mjs";

export const MARKER = "SIGN_IN_DATES";
const WORKER = "two-web-next-production";
const NOTICE_WAIT_MS = 60 * 60 * 1000;
const WRITE =
  /(?:insert\s+into|update)\s+(?:public\.)?"?account_retention\b|(?:insert|update)\(accountRetention\)/i;
const DEPLOY_TAG = /^([0-9a-f]{40})-\d+-\d+$/;

/** What the checked-out source does: "recorded" or "not-recorded". */
export function signInDates(root = ".") {
  const files = ["src", "web/src"].flatMap((dir) =>
    readdirSync(join(root, dir), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name)),
  );
  return files.some((file) => WRITE.test(readFileSync(file, "utf8"))) ? "recorded" : "not-recorded";
}

/** What a live version does, from the marker production-kit-config.mjs gave it. */
export function versionDates(version) {
  const commit = DEPLOY_TAG.exec(version?.annotations?.["workers/tag"] ?? "")?.[1];
  const found = (version?.resources?.bindings ?? []).filter((entry) => entry?.name === MARKER);
  // The marker shipped with the first build that records, so an older deploy records nothing.
  if (found.length === 0) return commit ? "not-recorded" : "unknown";
  const [, dates, marked] =
    /^(recorded|not-recorded)@([0-9a-f]{40})$/.exec(found.length === 1 ? found[0].text : "") ?? [];
  // keep_vars hands the marker on to a build that sets none. Then the commits differ.
  return dates && (!commit || commit === marked) ? dates : "unknown";
}

function assertAllowed({ next, serving, deployment, cleared, now }) {
  if (next === serving) return;
  if (next === "not-recorded") {
    throw new Refusal(
      `this build records no sign-in dates and the serving version ${serving === "recorded" ? "does" : "may"}, ` +
        "so a failed promotion would start recording again. First follow " +
        '"Stop recording sign-in dates" in docs/jobs-handoff.md',
    );
  }
  if (!deployment.id || cleared !== deployment.id) {
    throw new Refusal(
      `this build starts recording sign-in dates and deployment ${deployment.id} is not cleared for that. ` +
        'Finish "Before rolling out sign-in dates" in docs/operations/03_release.md',
    );
  }
  if (!(now - Date.parse(deployment.created_on) > NOTICE_WAIT_MS)) {
    throw new Refusal(
      `this build starts recording sign-in dates and deployment ${deployment.id} has not served for more than an hour`,
    );
  }
}

export async function main({
  argv = process.argv.slice(2),
  env = process.env,
  fetchImpl = fetch,
  now = Date.now,
  root = ".",
  log = console.log,
} = {}) {
  const [command, ...args] = argv;
  const access = {
    accountId: env.CLOUDFLARE_ACCOUNT_ID,
    token: env.CLOUDFLARE_API_TOKEN,
    fetchImpl,
  };
  try {
    const deployment = liveDeployment((await read(`${WORKER}/deployments`, access)).deployments);
    const live = new Map(deployment.versions.map((entry) => [entry.version_id, entry.percentage]));
    if (command === "ours") {
      const [prev, next, percentage] = args;
      const known = [...live.keys()].every((id) => id === prev || id === next);
      if (known && (percentage === undefined || (live.get(next) ?? 0) === Number(percentage)))
        return 0;
      log(`::error::Someone else moved ${WORKER} during this run. It serves ${[...live.keys()]}.`);
      return 3;
    }
    if (command !== "allow") throw new Refusal("unknown command");
    const [[id, percentage]] = live;
    if (live.size !== 1 || percentage !== 100)
      throw new Refusal(
        'traffic is split. First follow "End split or unknown web traffic" in docs/jobs-handoff.md',
      );
    if (args.length > 0 && args[0] !== id)
      throw new Refusal(`version ${id} serves now, not ${args[0]}`);
    const next = signInDates(root);
    const serving = versionDates(await read(`${WORKER}/versions/${id}`, access));
    const cleared = env.SIGN_IN_DATES_CLEARED_DEPLOYMENT;
    assertAllowed({ next, serving, deployment, cleared, now: now() });
    log(`Sign-in dates: ${next} by this build, ${serving} by serving version ${id}.`);
    return 0;
  } catch (error) {
    const reason = error instanceof Refusal ? error.message : "cannot tell what serves now";
    log(`::error::Sign-in dates: ${reason}.`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
