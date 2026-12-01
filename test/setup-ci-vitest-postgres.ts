import { ciVitestPostgresHost } from "./helpers/ci-vitest-postgres";

if (process.env.CI_VITEST_POSTGRES_WORKERS === "2") {
  const host = ciVitestPostgresHost(process.env);
  if (!host) throw new Error("Parallel Vitest requires a GitHub Actions Postgres worker slot");

  const url = `postgres://postgres:ci@${host}:5432/postgres`;
  process.env.DATABASE_URL = url;
  process.env.AUDIT_IMPORT_TEST_DATABASE_URL = url;
}
