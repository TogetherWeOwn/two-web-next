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
  if (target === "production") {
    if (!env.GITHUB_REF?.startsWith("refs/tags/production-"))
      refuse("Production migrations require a production- tag.");
    return { target, held: false };
  }
  if (env.GITHUB_REF !== "refs/heads/main")
    refuse("Staging migrations require the reviewed main branch.");
  assertStagingDeployHold(env);
  return { target, held: false };
}

export function assertStagingDeployHold(env) {
  if (env.STAGING_MIGRATION_HOLD !== "false")
    refuse(
      'Staging migrations are held (STAGING_MIGRATION_HOLD is not exactly "false"; absent, "true" and malformed values all hold).',
    );
  return { target: "staging", held: false };
}
