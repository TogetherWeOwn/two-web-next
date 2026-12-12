class AdmissionError extends Error {}

const refuse = (message) => {
  throw new AdmissionError(message);
};

export function stagingHoldState(value) {
  return value === "false" ? "released" : "held";
}

export function assertMigrationAdmission(env) {
  const target = env.MIGRATION_TARGET;
  if (target !== "staging" && target !== "production")
    refuse("Target must be staging or production.");
  if (env.GITHUB_REF !== "refs/heads/main") refuse("Migrations require the reviewed main branch.");
  if (target === "staging") assertStagingDeployHold(env);
  return { target, held: false };
}

export function assertStagingDeployHold(env) {
  if (env.STAGING_MIGRATION_HOLD !== "false")
    refuse(
      'Staging migrations are held (STAGING_MIGRATION_HOLD is not exactly "false"; absent, "true" and malformed values all hold).',
    );
  return { target: "staging", held: false };
}
