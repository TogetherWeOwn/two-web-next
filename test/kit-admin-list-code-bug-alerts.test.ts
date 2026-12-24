import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ALERT_ROUTES } from "../tail/worker";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p: string): string => readFileSync(join(root, p), "utf8");

const LEGS = [
  {
    route: "/admin/join-attempts",
    load: "web/src/routes/admin/join-attempts/+page.server.ts",
  },
  {
    route: "/admin/events",
    load: "web/src/routes/admin/events/+page.server.ts",
  },
] as const;

describe("Kit admin list legs alert on every failed read (source pins)", () => {
  it.each(LEGS)("$route: a failed read alerts before it answers 503 or rethrows", (leg) => {
    const source = read(leg.load);
    expect(source).toContain('} from "../../../../../src/alerts"');
    expect(source).toContain("if (!db) error(503");
    const call = `alertRequestError(err, { method: "GET", route: "${leg.route}" })`;
    const alertAt = source.indexOf(call);
    expect(alertAt).toBeGreaterThan(-1);
    expect(source.indexOf("if (isDatabaseUnavailable(err)) error(503")).toBeGreaterThan(alertAt);
    expect(source.indexOf("throw err;")).toBeGreaterThan(alertAt);
  });

  it("both list routes are allowlisted so the tail forwards their diagnostics", () => {
    for (const leg of LEGS) {
      expect(ALERT_ROUTES.has(leg.route), `${leg.route} must stay in ALERT_ROUTES`).toBe(true);
    }
  });

  it("the runbook carries one row per new line", () => {
    const runbook = read("docs/runbook-logs.md");
    expect(runbook).toContain("Seven `error.alert` diagnostics, one per Kit admin read leg.");
    for (const leg of LEGS) {
      expect(runbook).toContain(`\`route\` \`${leg.route}\``);
      expect(runbook).toContain(`"route":"${leg.route}"`);
      expect(runbook).toContain(`<Class>@${leg.route}`);
    }
  });
});
