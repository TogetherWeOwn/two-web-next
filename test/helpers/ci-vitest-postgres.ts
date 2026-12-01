export function ciVitestPostgresHost(env: NodeJS.ProcessEnv): string | undefined {
  if (
    env.CI !== "true" ||
    env.GITHUB_ACTIONS !== "true" ||
    env.CI_VITEST_POSTGRES_WORKERS !== "2"
  ) {
    return undefined;
  }
  if (env.VITEST_POOL_ID === "1") return "vitest-postgres-1";
  if (env.VITEST_POOL_ID === "2") return "vitest-postgres-2";
  return undefined;
}

export function ciVitestPostgresUrl(env: NodeJS.ProcessEnv): string | undefined {
  const host = ciVitestPostgresHost(env);
  return host && `postgres://postgres:ci@${host}:5432/postgres`;
}

export function ciVitestOperatorTestUrl(raw: string, env = process.env): string {
  if (raw !== ciVitestPostgresUrl(env)) return raw;
  const url = new URL(raw);
  url.hostname = "127.0.0.1";
  url.port = env.VITEST_POOL_ID === "1" ? "15432" : "15433";
  return url.href;
}
