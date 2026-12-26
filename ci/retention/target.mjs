import assert from "node:assert/strict";

export function target(env, head, local) {
  // No caller-supplied URLs, Wrangler environments or inherited database settings.
  for (const key of Object.keys(env)) {
    if (key.startsWith("RETENTION_"))
      assert(["RETENTION_TOKEN", "RETENTION_VERSION", "RETENTION_SUBDOMAIN"].includes(key));
    if (
      /^(?:PG[A-Z_]+|.*DATABASE_URL|CLOUDFLARE_.*|WRANGLER_HYPERDRIVE_.*|BOT_DB|DB|HYPERDRIVE)$/.test(
        key,
      )
    )
      assert(!env[key]);
  }
  assert.match(head, /^[a-f0-9]{40}$/);
  if (local) {
    assert(!env.GITHUB_ACTIONS && !env.CI && !env.RETENTION_TOKEN);
    return { local, head };
  }
  assert.equal(env.GITHUB_REPOSITORY, "TogetherWeOwn/two-web-next");
  assert.equal(env.GITHUB_EVENT_NAME, "workflow_dispatch");
  assert.equal(env.GITHUB_REF, "refs/heads/main");
  assert.equal(env.GITHUB_REF_PROTECTED, "true");
  assert.equal(env.GITHUB_ACTIONS, "true");
  for (const sha of [env.GITHUB_SHA, env.WORKFLOW_SHA, env.CANDIDATE, env.REVIEWED_SHA])
    assert.equal(sha, head);
  const run = `${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}`;
  assert.match(run, /^[1-9]\d{0,15}-[1-9]\d{0,4}$/);
  assert.match(env.RETENTION_VERSION, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
  assert.match(env.RETENTION_SUBDOMAIN, /^retention-ci-[a-z0-9]{1,32}$/);
  assert(/^[a-f0-9]{64}$/.test(env.RETENTION_TOKEN));
  return {
    local,
    head,
    run,
    origin: `https://retention-${run}.${env.RETENTION_SUBDOMAIN}.workers.dev`,
    version: env.RETENTION_VERSION,
  };
}
