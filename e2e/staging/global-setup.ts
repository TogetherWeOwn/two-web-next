import { requireGithubRunner } from "../ci-only.mjs";

export default async function globalSetup(): Promise<void> {
  requireGithubRunner();
}
