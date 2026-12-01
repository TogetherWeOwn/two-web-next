import { ciVitestPostgresUrl } from "./helpers/ci-vitest-postgres";

if (process.env.CI_VITEST_POSTGRES_WORKERS === "2") {
  const url = ciVitestPostgresUrl(process.env);
  if (!url) throw new Error("Parallel Vitest requires a GitHub Actions Postgres worker slot");

  process.env.DATABASE_URL = url;
  process.env.AUDIT_IMPORT_TEST_DATABASE_URL = url;
}
