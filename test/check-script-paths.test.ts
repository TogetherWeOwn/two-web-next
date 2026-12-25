import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const script = resolve(import.meta.dirname, "../ci/check-script-paths.mjs");

/** Runs the lint command on a repository that holds one document. */
function check(...lines: string[]) {
  const cwd = mkdtempSync(join(tmpdir(), "check-script-paths-"));
  try {
    writeFileSync(join(cwd, "guide.md"), `${lines.join("\n")}\n`);
    execFileSync("git", ["init", "-q"], { cwd });
    execFileSync("git", ["add", "."], { cwd });
    const { status, stderr } = spawnSync(process.execPath, [script], { cwd, encoding: "utf8" });
    const dead = [...stderr.matchAll(/^guide\.md links to (\S+), which does not exist\.$/gm)];
    return { status, dead: dead.map(([, target]) => target) };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

const passes = { status: 0, dead: [] };
const finds = (...dead: string[]) => ({ status: 1, dead });

describe.each([
  ["backtick", "`", "~"],
  ["tilde", "~", "`"],
])("links around a %s fence", (_, mark, other) => {
  const short = mark.repeat(3);
  const fence = mark.repeat(4);
  const long = mark.repeat(5);
  const example = "[example](missing.md)";
  const dead = "[dead](gone.md)";

  it.each([
    ["the same fence and the other marker", `${fence}${other}`],
    ["the other marker", other.repeat(4)],
    ["a shorter fence", short],
    ["a fence with text after it", `${fence} text`],
    ["a longer fence with text after it", `${long}text`],
    ["a fence indented as code", `    ${fence}`],
  ])("stay hidden after %s", (_, line) => {
    expect(check(`${fence}md`, line, example, fence)).toEqual(passes);
    expect(check(`${fence}md`, line, example, fence, dead)).toEqual(finds("gone.md"));
  });

  it.each([
    ["an equal fence", fence],
    ["a longer fence", long],
    ["a fence with spaces after it", `${fence} \t`],
    ["a slightly indented fence", `   ${fence}`],
  ])("are checked again after %s", (_, line) => {
    expect(check(`${fence}md`, example, line, dead)).toEqual(finds("gone.md"));
  });

  it("stay hidden when nothing closes the fence", () => {
    expect(check(`${fence}md`, example)).toEqual(passes);
  });
});

it("checks links after inline code that starts a line", () => {
  expect(check("```a``` b", "[dead](gone.md)", "```c``` d")).toEqual(finds("gone.md"));
});

it("reads links in angle brackets and reference definitions", () => {
  expect(
    check("[site](<https://example.com>) [part](<#part>) [root](</root>) [self](<guide.md>)"),
  ).toEqual(passes);
  expect(check("[dead](<gone.md>)", "", "[lost]: <lost.md>")).toEqual(finds("gone.md", "lost.md"));
});
