export const prior = "01234567-0123-4567-8123-456789abcdee";
const current = "01234567-0123-4567-8123-456789abcdef";
export const older = "01234567-0123-4567-8123-456789abcded";

export const invalidTargets = (stagingName) => [
  { routes: ["example.invalid/*"] },
  { triggers: {} },
  { migrations: [] },
  { name: stagingName },
  { observability: { enabled: true, issues: { enabled: true }, traces: { enabled: true } } },
];

export const mutationCases = [
  [{}, { expected: prior }, /pointer is stale/, []],
  [{ pager: false }, {}, /pager binding missing/, []],
  [{ next: current }, {}, /readback did not match/, ["deploy"]],
  [{ tag: "other" }, {}, /readback did not match/, ["deploy"]],
  [{}, {}, null, ["deploy"]],
  [{}, { target: older }, /previous serving version/, []],
  [{}, { target: current }, /pins must differ/, []],
  [{ pager: false }, { target: prior }, /pager binding missing/, []],
  [{ restored: current }, { target: prior }, /rollback readback failed/, ["rollback"]],
  [{}, { target: prior }, null, ["rollback"]],
  [{ live: prior }, { target: prior }, null, []],
].map(([fixture, pins, error, calls]) => ({
  fixture,
  pins: { expected: current, tag: "candidate", ...pins },
  error,
  calls,
}));

const deployment = (seconds, version_id) => ({
  created_on: `2026-10-01T00:00:${seconds}Z`,
  versions: [{ version_id, percentage: 100 }],
});

const history = [deployment("03", current), deployment("02", prior), deployment("01", older)];

export function wranglerFixture({
  live = current,
  next = older,
  restored,
  tag = "candidate",
  pager = true,
} = {}) {
  const calls = [];
  let deployments = live === current ? history : [deployment("04", live), ...history];
  const run = (command, subcommand, id) => {
    switch (command) {
      case "deployments":
        return deployments;
      case "versions":
        return {
          resources: {
            bindings: pager ? [{ name: "OPS_ALERT_WEBHOOK_URL", type: "secret_text" }] : [],
          },
          annotations: { "workers/tag": tag },
        };
      case "deploy":
      case "rollback":
        calls.push(command);
        deployments = [
          deployment("05", command === "rollback" ? (restored ?? subcommand) : next),
          ...deployments,
        ];
        return undefined;
      default:
        throw new Error(`Unexpected fixture command: ${command} ${id}`);
    }
  };
  return { run, calls };
}
