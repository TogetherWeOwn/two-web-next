import { inject } from "vitest";
import { buildFixtureWorker } from "../../ci/kit-fixture-worker";
import type {} from "./site-pages-context";

export function kitWorkerBundle(localCapture = false, entryPoint = "src/worker.ts") {
  return buildFixtureWorker(entryPoint, inject("kitApp"), localCapture);
}
