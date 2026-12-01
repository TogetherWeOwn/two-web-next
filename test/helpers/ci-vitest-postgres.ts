export function ciVitestPostgresHost(env: NodeJS.ProcessEnv): string | undefined {
  if (
    env.CI !== "true" ||
    env.GITHUB_ACTIONS !== "true" ||
    env.CI_VITEST_POSTGRES_WORKERS !== "2"
  ) {
    return undefined;
  }
  if (env.VITEST_POOL_ID === "1") return "127.0.0.2";
  if (env.VITEST_POOL_ID === "2") return "127.0.0.3";
  return undefined;
}
