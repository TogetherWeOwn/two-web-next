import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

// Merge-queue runs (gh-readonly-queue/*) execute the queued commit's workflow
// files and can read every repository secret. Secrets therefore live only in
// Environments limited to `main`, so a job may read one only when it binds an
// Environment. Two exceptions read no value: a reusable-workflow call passes
// secrets by name to called jobs that bind their own Environment, and a
// preflight's BROADER_SCOPE_SECRETS check proves a secret is NOT repo-scoped.
const dir = ".github/workflows";
const secretRef = /secrets\.([A-Z][A-Z0-9_]*)/g;

describe("environment-scoped secrets", () => {
  it("no job outside an Environment reads a repository secret", () => {
    const offenders: string[] = [];
    for (const file of readdirSync(dir).filter((name) => name.endsWith(".yml"))) {
      const jobs = parse(readFileSync(`${dir}/${file}`, "utf8")).jobs ?? {};
      for (const [id, job] of Object.entries<Record<string, unknown>>(jobs)) {
        if (job.environment || job.uses) continue;
        const { steps = [], ...rest } = job as { steps?: { env?: object }[] };
        const scrubbed = steps.map((step) => {
          const { BROADER_SCOPE_SECRETS: _absence, ...env } = (step.env ?? {}) as object & {
            BROADER_SCOPE_SECRETS?: unknown;
          };
          return { ...step, env };
        });
        const text = JSON.stringify({ ...rest, steps: scrubbed });
        for (const [, name] of text.matchAll(secretRef)) {
          if (name !== "GITHUB_TOKEN") offenders.push(`${file} ${id} ${name}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
