// Stands in for npx, node checks that need the network, and Cloudflare's read API
// while the real scripts/deploy.sh runs. State is in $FAKE_STATE. $FAULT names the
// check that fails, for example "error-rate@100", or "by-hand@50".
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const { FAKE_STATE, FAULT } = process.env;
const state = JSON.parse(readFileSync(FAKE_STATE, "utf8"));
const live = () => state.deployments.at(-1);
const deploy = (versions, worker = state) => {
  state.now += state.stepMs ?? 60_000;
  const created_on = new Date(state.now).toISOString();
  worker.deployments.push({ id: randomUUID(), created_on, versions });
};
const metadata = (id) => ({
  id,
  annotations: { "workers/tag": state.versions[id].tag },
  resources: {
    bindings: Object.entries(state.versions[id].vars).map(([name, text]) => ({
      name,
      type: "plain_text",
      text,
    })),
  },
});

function wrangler(command) {
  const args = command.split(" ");
  if (command.includes("alerts")) return;
  if (command.startsWith("wrangler deployments list")) return state.deployments;
  if (command.startsWith("wrangler versions list"))
    return Object.keys(state.versions).map(metadata);
  if (command.startsWith("wrangler versions upload")) {
    const { vars } = JSON.parse(readFileSync(args[args.indexOf("--config") + 1], "utf8"));
    state.uploaded = randomUUID();
    state.versions[state.uploaded] = { tag: args[args.indexOf("--tag") + 1], vars };
  } else if (command.startsWith("wrangler versions deploy")) {
    const specs = args.filter((arg) => /@\d+$/.test(arg)).map((arg) => arg.split("@"));
    deploy(specs.map(([version_id, pct]) => ({ version_id, percentage: Number(pct) })));
  } else if (command.startsWith("wrangler rollback")) {
    deploy([{ version_id: args[2], percentage: 100 }]);
  } else if (command.startsWith("wrangler deploy --config wrangler.jobs.jsonc")) {
    const id = randomUUID();
    state.jobs.messages[id] = args[args.indexOf("--message") + 1];
    state.jobsSeconds = process.env.LIMIT;
    deploy([{ version_id: id, percentage: 100 }], state.jobs);
  } else if (!command.startsWith("wrangler deploy --config")) {
    throw new Error(`Unexpected command: ${command}`);
  }
}

function check(command) {
  const share = live().versions.find((entry) => entry.version_id === state.uploaded)?.percentage;
  const [fault, at] = (FAULT ?? "").split("@");
  if (at !== String(share)) return;
  if (fault === "by-hand" && command.includes("smoke"))
    deploy([{ version_id: state.byHand, percentage: 100 }]);
  else if (command.includes(fault)) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [tool, ...args] = process.argv.slice(2);
  const command = args.join(" ");
  if (tool === "npx") {
    const result = wrangler(command);
    // deploy.sh pipes reads into node, which loads the state at the same time.
    if (result) process.stdout.write(JSON.stringify(result));
    else writeFileSync(FAKE_STATE, JSON.stringify(state));
  } else if (command.includes("overdue-addresses")) {
    process.stdout.write(`${state.overdue}\n`);
  } else if (
    /^-e|gradual-promote\.mjs|production-kit-config|sign-in-dates|jobs-handover/.test(command)
  ) {
    const read = /sign-in-dates|jobs-handover/.test(command)
      ? ["--import", import.meta.filename]
      : [];
    process.exitCode = spawnSync(process.execPath, [...read, ...args], { stdio: "inherit" }).status;
  } else {
    check(command);
    writeFileSync(FAKE_STATE, JSON.stringify(state));
  }
} else {
  Date.now = () => state.now;
  globalThis.fetch = async (url) => {
    const id = /\/versions\/(.+)$/.exec(url)?.[1];
    if (url.includes("/two-web-jobs-production/")) {
      const bindings = [
        { name: "ACCOUNT_GAME_RETENTION_ENABLED", type: "plain_text", text: "false" },
      ];
      const annotations = { "workers/message": state.jobs.messages[id] };
      const version = { id, annotations, resources: { bindings } };
      const result = id ? version : { deployments: state.jobs.deployments };
      return Response.json({ success: true, result });
    }
    const result = id ? metadata(id) : { deployments: state.deployments };
    return Response.json({ success: true, result });
  };
}
