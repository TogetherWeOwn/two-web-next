export const stagingLane = {
  group: "deploy-staging",
  "cancel-in-progress": false,
  queue: "max",
};

export const stagingPlans = {
  deploy: ["check-mutation", "apply-migrations", "replace-allocation"],

  rollback: ["check-mutation", "rollback-worker"],

  drill: ["check-mutation", "record-versions", "rollback-worker", "restore-worker"],

  e2e: ["observe-allocation", "check-e2e", "run-journeys"],
};
