import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const cwd = fileURLToPath(new URL("..", import.meta.url));

/**
 * What keeps this checkout from being exactly `commit`, or null. A version tag
 * names a commit, and ci/alert-writers.mjs trusts it. A build of other code
 * must not get that tag.
 */
export function checkoutProblem(commit) {
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const head = git("rev-parse", "HEAD");
  if (head !== commit) return `The checkout is at ${head}, not at ${commit}.`;
  const changes = git("status", "--porcelain");
  return changes ? `The checkout holds changes that ${commit} does not:\n${changes}` : null;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const problem = checkoutProblem(process.argv[2]);
  if (problem) {
    console.error(problem);
    process.exitCode = 1;
  }
}
