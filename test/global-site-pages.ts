import type { TestProject } from "vitest/node";
import { buildSitePages } from "./helpers/site-pages";

export default async function globalSitePages(project: TestProject) {
  const { url, cleanup } = await buildSitePages();
  project.provide("sitePages", url);
  return cleanup;
}
