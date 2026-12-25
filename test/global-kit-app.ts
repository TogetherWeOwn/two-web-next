import type { TestProject } from "vitest/node";
import { buildKitApp } from "../ci/kit-fixture-worker";

export default async function globalKitApp(project: TestProject) {
  const { path, cleanup } = await buildKitApp();
  project.provide("kitApp", path);
  return cleanup;
}
