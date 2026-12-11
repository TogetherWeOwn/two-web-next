import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

export function requireCaptureArtifact(server) {
  const files = statSync(server).isFile()
    ? [server]
    : readdirSync(server, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith(".js"))
        .map((entry) => join(entry.parentPath, entry.name));
  let instant = false;
  let gate = false;
  for (const file of files) {
    const code = readFileSync(file, "utf8");
    instant ||= code.includes("2098-12-31T20:00:00Z");
    gate ||= code.includes("__TWO_LOCAL_CAPTURE__");
    if (instant && gate) return;
  }
  throw new Error(
    "kit-worker-dev: capture code missing; rebuild with SSR_CAPTURE_FIXTURE=true npm run build --prefix web",
  );
}
