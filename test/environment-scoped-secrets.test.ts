import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

// Merge-queue runs (gh-readonly-queue/*) execute the queued commit's workflow
// files and can read every repository secret. Secrets therefore live only in
// Environments limited to `main`, so a job may read one only when it binds an
// Environment. A preflight's BROADER_SCOPE_SECRETS absence check reads no value.
const dir = ".github/workflows";
// Actions resolves context and function names case-insensitively; a computed
// index (secrets[format(...)], secrets[env.X]) can name any secret, so it fails.
const secretRef =
  /(?<![\w/.-])secrets\s*(?:\.\s*([A-Za-z_]\w*)|\[\s*\\?['"]([^'"\\]+)\\?['"]\s*\]|\[)|tojson\s*\(\s*secrets\s*\)/gi;
const absenceCheck = /^\$\{\{\s*secrets\.\w+ != ''(?:\s*\|\|\s*secrets\.\w+ != '')*\s*\}\}$/i;
// Reusable-workflow calls pass these by name; each called job binds its own
// Environment (production or staging), whose secret takes precedence. The
// webhook key is the known exception: rollback-production.yml@38581ef4's
// notify binds no Environment, so it gets an empty key (and only warns) until
// that pin moves to a version whose notify binds main-ci.
const passedByName: Record<string, string[]> = {
  "deploy-production.yml auto-rollback": [
    "PAPERCLIP_DEPLOY_WEBHOOK_SECRET",
    "PRODUCTION_CLOUDFLARE_ACCOUNT_ID",
    "PRODUCTION_CLOUDFLARE_API_TOKEN",
  ],
  "staging-rollback-drill.yml rollback": ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN"],
  "staging-rollback-drill.yml restore": ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN"],
};
const names = (value: unknown) =>
  [...JSON.stringify(value ?? null).matchAll(secretRef)].map(([ref, dot, bracket]) =>
    /^tojson/i.test(ref)
      ? "toJSON(secrets)"
      : ((dot ?? bracket)?.toUpperCase() ?? "computed secrets[...] index"),
  );

describe("environment-scoped secrets", () => {
  it("no job outside an Environment reads a repository secret", () => {
    const offenders: string[] = [];
    for (const file of readdirSync(dir).filter((name) => /\.ya?ml$/.test(name))) {
      const workflow = parse(readFileSync(`${dir}/${file}`, "utf8"));
      for (const name of names(workflow.env))
        if (name !== "GITHUB_TOKEN") offenders.push(`${file} env ${name}`);
      for (const [id, job] of Object.entries<Record<string, unknown>>(workflow.jobs ?? {})) {
        if (job.environment) continue;
        const key = `${file} ${id}`;
        const read = job.uses
          ? [...(job.secrets === "inherit" ? ["inherit"] : []), ...names(job)]
          : names({
              ...job,
              steps: ((job.steps ?? []) as { env?: Record<string, unknown> }[]).map((step) => {
                const env = { ...step.env };
                if (absenceCheck.test(String(env.BROADER_SCOPE_SECRETS ?? "").replace(/\s+/g, " ")))
                  delete env.BROADER_SCOPE_SECRETS;
                return { ...step, env };
              }),
            });
        const allowed = new Set(job.uses ? passedByName[key] : []);
        for (const name of read)
          if (name !== "GITHUB_TOKEN" && !allowed.has(name)) offenders.push(`${key} ${name}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
