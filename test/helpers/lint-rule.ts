import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expect } from "vitest";

const root = resolve(import.meta.dirname, "../..");

type Diagnostic = {
  category?: string;
  location: { path: string; start: { line: number } };
};

/** Lints the files with the repository's Biome config and returns the lines a plugin rule rejects. */
export function rejected(files: Record<string, string[]>) {
  const cwd = mkdtempSync(join(tmpdir(), "lint-rule-"));
  try {
    cpSync(join(root, "biome.json"), join(cwd, "biome.json"));
    cpSync(join(root, "ci/biome"), join(cwd, "ci/biome"), { recursive: true });
    for (const [path, lines] of Object.entries(files)) {
      mkdirSync(dirname(join(cwd, path)), { recursive: true });
      writeFileSync(join(cwd, path), `${lines.join("\n")}\n`);
    }
    const args = ["lint", "--vcs-enabled=false", "--only=plugin", "--max-diagnostics=none"];
    const { stdout, stderr } = spawnSync(
      join(root, "node_modules/.bin/biome"),
      [...args, "--reporter=json", ...Object.keys(files)],
      { cwd, encoding: "utf8" },
    );
    expect(stdout, stderr).toContain('"diagnostics"');
    const { diagnostics } = JSON.parse(stdout) as { diagnostics: Diagnostic[] };
    const found: Record<string, string[]> = {};
    // Biome lints in parallel and reports in no fixed order.
    diagnostics.sort((a, b) => a.location.start.line - b.location.start.line);
    for (const { category, location } of diagnostics) {
      if (category !== "plugin") continue;
      (found[location.path] ??= []).push(files[location.path]![location.start.line - 1]!);
    }
    return found;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

export const rejectedIn = (path: string, lines: string[]) =>
  rejected({ [path]: lines })[path] ?? [];
