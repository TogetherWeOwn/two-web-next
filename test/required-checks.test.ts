import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { baseCiOkNeeds, ciOkNeeds, evidenceJobs, expectedCiOkNeeds } from "./helpers/ci-ok-needs";

// A required check whose workflow never starts leaves the PR pending forever,
// and a skipped job counts as passing. These pins keep CONTRIBUTING, the job
// names the rulesets match on, the unfiltered pull_request triggers and the
// aggregator guards (which run unless their own run was cancelled) in agreement.
const dir = ".github/workflows";
const workflows = readdirSync(dir)
  .filter((name) => name.endsWith(".yml"))
  .map((name) => ({ name, text: readFileSync(join(dir, name), "utf8") }));
// Locally defined checks whose job must live in a repo workflow; the doc test
// below uses `documented`, which also names the app-installed and
// organization-managed required checks that no local workflow defines.
const required = ["ci-ok", "gitleaks", "e2e-ok", "pr-lint"];
const openPr = "github.event_name != 'pull_request' || github.event.pull_request.state == 'open'";
const closedPr =
  "(github.event_name == 'pull_request' && github.event.pull_request.state != 'open')";
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const documented = [
  "ci-ok",
  "gitleaks",
  "e2e-ok",
  "pr-size-gate / gate",
  "Devin Review",
  "pr-standards",
  "CodeQL",
  "pr-lint",
];
const triggers = (text: string) => text.split(/\non:\n/)[1]?.split(/\n\S/)[0] ?? "";
// Children of the pull_request trigger: filters (paths, branches) live here.
const pullRequestBlock = (text: string) =>
  triggers(text).match(/(?:^|\n)  pull_request:[^\n]*((?:\n {4,}[^\n]*)*)/)?.[1] ?? "";
const job = (text: string, id: string) =>
  text.split(new RegExp(`\\n  ${id}:\\n`))[1]?.split(/\n  [A-Za-z0-9_-]+:\n/)[0] ?? "";
const evidenceGuard = (block: string, id: string, variable: string) => {
  const pattern = new RegExp(
    `^name: [^\\n]+\\n        env:\\n          ${variable}: \\$\\{\\{ needs\\.${id}\\.result \\}\\}\\n        run: ([^\\n]+)\\n*$`,
  );
  return block
    .split(/\n      - /)
    .slice(1)
    .map((step) => step.split(/\n    \S/)[0]?.match(pattern)?.[1])
    .find((guard) => guard !== undefined);
};
const guardStatus = (guard: string, variable: string, result: string) =>
  spawnSync("bash", ["-c", guard], { env: { [variable]: result } }).status;

describe("required checks always report", () => {
  it("CONTRIBUTING names exactly the checks the rulesets require", () => {
    const section =
      readFileSync("CONTRIBUTING.md", "utf8")
        .split("### Branch protection and required checks")[1]
        ?.split(/\n#{2,3} /)[0] ?? "";
    // Each bullet is "`ruleset`: ... `check` ... must pass."; drop the ruleset name.
    const named = section
      .split(/\n- /)
      .slice(1)
      .flatMap((bullet) =>
        [...(bullet.split("\n\n")[0] ?? "").matchAll(/`([^`]+)`/g)].map((m) => m[1]).slice(1),
      );
    expect(named).toEqual(documented);
    expect(named).not.toContain("CodeRabbit");
    expect(section).toContain("CodeRabbit is advisory");
    expect(section).not.toMatch(/CodeRabbit is(?![^.]*\badvisory\b)[^.]*\brequired\b/);
  });

  it("AGENTS.md and README.md name the live required set, not the retired check triple", () => {
    for (const file of ["AGENTS.md", "README.md"]) {
      const text = readFileSync(file, "utf8");
      for (const context of required) {
        expect(text).toContain(`\`${context}\``);
      }
      // The retired "`check`, `gitleaks` and `pr-lint`" triple must not come back.
      expect(text).not.toMatch(/`check`, `gitleaks`/);
    }
  });

  it.each(required)(
    "%s is one job in a workflow with an unfiltered pull_request trigger",
    (context) => {
      // A job may take another name only while it is skipped for a closed PR
      // (see the closed-PR test below), so the required name never reports a skip.
      const owners = workflows.filter(({ text }) =>
        new RegExp(
          `\\n    name: (${context}|\\$\\{\\{ ${escape(closedPr)} && 'pr-gates ignored edit \\([a-z]+\\)' \\|\\| '${context}' \\}\\})\\n`,
        ).test(text),
      );
      expect(owners.map(({ name }) => name)).toHaveLength(1);
      const text = owners[0]?.text ?? "";
      expect(triggers(text)).toMatch(/(^|\n)  pull_request:/);
      expect(pullRequestBlock(text)).not.toMatch(
        /\b(paths|paths-ignore|branches|branches-ignore):/,
      );
    },
  );

  it("check waits for dependency admission but not the independent heavy jobs", () => {
    const ci = readFileSync(join(dir, "ci.yml"), "utf8");
    const check = job(ci, "check");
    // The pre-install gate is the only new prerequisite; keep performance and
    // accessibility jobs off the check job's critical path.
    const needs = check.match(/\n    needs: \[([^\]]*)\]\n/)?.[1]?.split(/,\s*/) ?? [];
    expect(needs).toEqual(["scope", "dependency-admission"]);
    expect(check).toMatch(/\n    if: \$\{\{ !cancelled\(\) \}\}\n/);
    expect(job(ci, "ci-ok")).toContain('run: test "$A11Y_RESULT" = success');
  });

  it("documents ci-ok as the result gate for accessibility and performance", () => {
    const performance = readFileSync("docs/performance-budgets.md", "utf8");
    const accessibility = readFileSync("docs/a11y-ci.md", "utf8");
    for (const doc of [performance, accessibility]) {
      expect(doc).toMatch(/required\s+`ci-ok` job/);
      expect(doc).toContain("standalone `check`");
    }
    expect(performance).toMatch(/both `lighthouse` and `bundle-budget`\s+must succeed/);
    expect(performance).toContain("fails `ci-ok`");
    expect(accessibility).toMatch(/fails\s+`ci-ok`/);
    expect(performance).not.toMatch(/required `check` job depends on \*\*both\*\*/);
    expect(accessibility).not.toMatch(/required `check` job/);
  });

  it("gitleaks scans even when pr-lint failed", () => {
    const gitleaks = job(readFileSync(join(dir, "pr-gates.yml"), "utf8"), "gitleaks");
    expect(gitleaks).toContain(`\n    if: \${{ !cancelled() && (${openPr}) }}\n`);
  });

  it("skips pr-gates only for closed PRs, and never under a required name", () => {
    const text = readFileSync(join(dir, "pr-gates.yml"), "utf8");
    for (const [name, label] of [
      ["pr-lint", "lint"],
      ["gitleaks", "scan"],
    ] as const) {
      const block = job(text, name);
      // The skip condition and the renaming condition are exact complements.
      expect(block).toContain(
        `    name: \${{ ${closedPr} && 'pr-gates ignored edit (${label})' || '${name}' }}\n`,
      );
      expect(block).toMatch(
        new RegExp(
          `\\n    if: (\\$\\{\\{ !cancelled\\(\\) && \\()?${escape(openPr)}\\)?( \\}\\})?\\n`,
        ),
      );
    }
  });

  it("ci-ok aggregates the gated jobs", () => {
    const ci = readFileSync(join(dir, "ci.yml"), "utf8");
    const ok = job(ci, "ci-ok");
    expect(ciOkNeeds(ok)).toEqual(expectedCiOkNeeds());
    expect(ok).toContain("BOT_CONTRACT_RESULT: ${{ needs.bot-contract-drift.result }}");
    expect(ok).toContain('run: test "$BOT_CONTRACT_RESULT" = success');
    expect(ok).toMatch(/\n    if: \$\{\{ !cancelled\(\) \}\}\n/);
    // ci-ok is required (ruleset protect-main); the change-gating section documents what it aggregates.
    expect(readFileSync("CONTRIBUTING.md", "utf8")).toContain("### Change-gated CI and `ci-ok`");
  });

  it("recognizes multiline dependency lists without dropping any required job", () => {
    const expected = [...baseCiOkNeeds, ...evidenceJobs.map(({ job }) => job)];
    const block = `\n    needs:\n      [\n        ${expected.join(",\n        ")},\n      ]\n`;
    expect(ciOkNeeds(block)).toEqual(expected);
    for (const missing of expected) {
      expect(ciOkNeeds(block.replace(`        ${missing},\n`, ""))).not.toEqual(expected);
    }
  });

  it("rejects missing or conditional evidence guards and non-success results", () => {
    for (const { job: id, variable } of evidenceJobs) {
      const block = `\n      - name: Require evidence\n        env:\n          ${variable}: \${{ needs.${id}.result }}\n        run: test "$${variable}" = success\n`;
      const guard = evidenceGuard(block, id, variable);
      expect(guard).toBeDefined();
      expect(evidenceGuard("", id, variable)).toBeUndefined();
      expect(
        evidenceGuard(
          block.replace("        env:", "        if: false\n        env:"),
          id,
          variable,
        ),
      ).toBeUndefined();
      expect(evidenceGuard(`${block}        if: false\n`, id, variable)).toBeUndefined();
      expect(
        evidenceGuard(`${block}        continue-on-error: true\n`, id, variable),
      ).toBeUndefined();
      for (const [result, status] of [
        ["success", 0],
        ["failure", 1],
        ["skipped", 1],
        ["cancelled", 1],
        ["", 1],
      ] as const) {
        expect(guardStatus(guard ?? "exit 99", variable, result)).toBe(status);
      }
    }
  });

  it("requires unconditional, fail-closed evidence result guards when evidence exists", () => {
    const ok = job(readFileSync(join(dir, "ci.yml"), "utf8"), "ci-ok");
    for (const { file, job: id, variable } of evidenceJobs) {
      if (!existsSync(file)) continue;
      const guard = evidenceGuard(ok, id, variable);
      expect(guard, `${id} needs an unconditional result guard`).toBeDefined();
      for (const [result, status] of [
        ["success", 0],
        ["failure", 1],
        ["skipped", 1],
        ["cancelled", 1],
        ["", 1],
      ] as const) {
        expect(
          guardStatus(guard ?? "exit 99", variable, result),
          `${id}: ${result || "missing"}`,
        ).toBe(status);
      }
    }
  });

  it("runs the production fixture comparison against matching and mismatched bytes", () => {
    const ci = readFileSync(join(dir, "ci.yml"), "utf8");
    const drift = job(ci, "bot-contract-drift");
    const script = drift.match(
      /      - name: Compare canonical bot fixture with site mirror\n        run: \|\n((?:          .*\n)+)/,
    )?.[1];
    expect(script).toBeDefined();
    const root = mkdtempSync(join(tmpdir(), "bot-contract-drift-"));
    try {
      mkdirSync(join(root, "bin"));
      mkdirSync(join(root, "test/fixtures"), { recursive: true });
      const canonical = join(root, "canonical.json");
      const mirror = join(root, "test/fixtures/bot-site-contract-v2.json");
      writeFileSync(
        join(root, "bin/curl"),
        '#!/bin/bash\nwhile [ "$1" != "-o" ]; do shift; done\ncp "$CANONICAL_FIXTURE" "$2"\n',
        { mode: 0o755 },
      );
      const run = (source: string, local: string) => {
        writeFileSync(canonical, source);
        writeFileSync(mirror, local);
        return spawnSync("bash", ["-e", "-c", script ?? ""], {
          cwd: root,
          env: {
            ...process.env,
            PATH: `${join(root, "bin")}:${process.env.PATH}`,
            CANONICAL_FIXTURE: canonical,
          },
          encoding: "utf8",
          timeout: 3000,
        });
      };
      expect(run("same", "same").status).toBe(0);
      expect(run("canonical changed", "same").status).toBe(1);
      expect(run("same", "mirror changed").status).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // package.json declares `^22.23.0 || >=24` (22.23.0 is the 22.x floor
  // verified end to end against this repo's suite and lockfile); the 24
  // jobs alone ship the 22 range to developers unverified. The compat leg
  // pins the exact engines floor and ci-ok fails unless it succeeded, so
  // the leg cannot silently drift to a newer 22.x or report skipped. The
  // matrix runs weekly and on changes that can move the floor.
  it("node22-compat runs lint, typecheck and unit tests on the exact Node 22.23.0 floor", () => {
    const ci = readFileSync(join(dir, "ci.yml"), "utf8");
    const leg = job(ci, "node22-compat");
    expect(leg).toContain("name: node22-compat");
    expect(leg).toMatch(
      /\n    needs: \[scope, node22-boat, node22-shard, node22-boat-after-cancel\]\n/,
    );
    expect(leg).toMatch(/\n    if: \$\{\{ !cancelled\(\) \}\}\n/);
    expect(leg).toContain("image: node:22.23.0-bookworm");
    const shard = job(ci, "node22-shard");
    expect(shard).toContain("image: node:22.23.0-bookworm");
    expect(shard).toMatch(/node-version: 22\.23\.0\n/);
    expect(shard).toContain('test "$(node --version)" = "v22.23.0"');
    expect(shard).toContain('if [ "$SHARD" = 1 ]; then npm run lint && npm run typecheck');
    expect(shard).toContain('npm test -- --shard="$SHARD/$SHARDS"');
    expect(leg).toContain("--merge-reports=vitest-blob");
    // Like `check`, the leg always reports: its first step fails on a red
    // scope, and docs-only or draft PRs fast-pass instead of skipping.
    const steps = leg.split("\n    steps:\n")[1] ?? "";
    expect(steps).toMatch(/^      - name: Require successful scope\n/);
    expect(leg).toContain(
      "needs.scope.outputs.docs_only == 'true' || needs.scope.outputs.draft == 'true'",
    );
    expect(leg).toContain("needs.scope.outputs.draft != 'true'");
    expect(job(ci, "ci-ok")).toContain("Require successful Node 22 compatibility leg");
  });

  // The Node 22 replay is selected, not dropped: an unselected run must leave
  // the matrix skipped, and any doubt about the changed files selects it.
  it("selects the Node 22 matrix on scheduled runs and on changes that can move the floor", () => {
    const ci = readFileSync(join(dir, "ci.yml"), "utf8");
    const scope = job(ci, "scope");
    expect(scope).toContain("node22: ${{ steps.node22.outputs.node22 }}");
    expect(job(ci, "node22-shard")).toContain("&& needs.scope.outputs.node22 == 'true' }}");
    const leg = job(ci, "node22-compat");
    expect(leg).toContain("|| needs.scope.outputs.node22 != 'true'\n");
    expect(leg).toMatch(
      /- name: Scope fast pass\n(?:.*\n){1,6}?.*test "\$SHARD_RESULT" = skipped\n/,
    );
    expect(leg).toContain('case "$NODE22_SELECTED" in true|false) ;; *) exit 1 ;; esac');
    // Listing failures must select the replay, not fail scope.
    for (const name of ["actions/checkout@", "name: List main-push or merge-queue changed files"]) {
      const step = scope
        .split("\n      - ")
        .find((entry) => entry.includes(name) && entry.includes("merge_group"));
      expect(step, name).toContain("continue-on-error: true\n");
    }
    for (const step of leg.split("\n      - ").slice(1)) {
      if (step.includes("needs.scope.outputs.docs_only != 'true'")) {
        expect(step).toMatch(/ && needs\.scope\.outputs\.node22 == 'true'$/m);
      }
    }
    const select = scope
      .split("      - id: node22\n")[1]
      ?.split("        run: |\n")[1]
      ?.split("\n      - ")[0];
    expect(select).toBeDefined();
    const script = (select ?? "exit 99")
      .split("\n")
      .map((line) => line.replace(/^ {10}/, ""))
      .join("\n");
    const temp = mkdtempSync(join(tmpdir(), "node22-select-"));
    try {
      const pick = (event: string, files?: { pr?: string; changed?: number; push?: string }) => {
        rmSync(join(temp, "pr-files.tsv"), { force: true });
        rmSync(join(temp, "event-files.txt"), { force: true });
        rmSync(join(temp, "event-files.txt.ok"), { force: true });
        if (files?.pr !== undefined) writeFileSync(join(temp, "pr-files.tsv"), files.pr);
        if (files?.push !== undefined) {
          writeFileSync(join(temp, "event-files.txt"), files.push);
          writeFileSync(join(temp, "event-files.txt.ok"), "");
        }
        const output = join(temp, "output");
        writeFileSync(output, "");
        const run = spawnSync("bash", ["-c", script], {
          env: {
            PATH: process.env.PATH,
            RUNNER_TEMP: temp,
            GITHUB_OUTPUT: output,
            EVENT_NAME: event,
            CHANGED_FILES: String(files?.changed ?? ""),
          },
          encoding: "utf8",
        });
        expect(run.status, run.stderr).toBe(0);
        return readFileSync(output, "utf8");
      };
      expect(pick("schedule")).toBe("node22=true\n");
      expect(pick("workflow_dispatch")).toBe("node22=true\n");
      expect(pick("pull_request", { pr: "src/a.ts\t\nweb/b.svelte\t\n", changed: 2 })).toBe(
        "node22=false\n",
      );
      for (const path of [
        "package.json",
        "package-lock.json",
        "web/package.json",
        "web/package-lock.json",
        "npm-shrinkwrap.json",
        "web/npm-shrinkwrap.json",
        "vitest.config.ts",
        "tier0/vitest.config.ts",
        "ci/build-leaf-css.mjs",
        "ci/css-dictionary.mjs",
        ".nvmrc",
        ".github/workflows/ci.yml",
        "ci/node22-progress.mjs",
        "ci/vitest-postgres.sh",
      ]) {
        expect(pick("pull_request", { pr: `src/a.ts\t\n${path}\t\n`, changed: 2 })).toBe(
          "node22=true\n",
        );
        expect(pick("push", { push: `src/a.ts\n${path}\n` })).toBe("node22=true\n");
        expect(pick("merge_group", { push: `${path}\n` })).toBe("node22=true\n");
      }
      // A rename away from a manifest still selects the replay.
      expect(pick("pull_request", { pr: "src/a.ts\tpackage.json\n", changed: 1 })).toBe(
        "node22=true\n",
      );
      // An incomplete or missing file list fails toward running the replay.
      expect(pick("pull_request", { pr: "src/a.ts\t\n", changed: 2 })).toBe("node22=true\n");
      expect(pick("pull_request", { pr: "", changed: 0 })).toBe("node22=true\n");
      expect(pick("push")).toBe("node22=true\n");
      expect(pick("merge_group")).toBe("node22=true\n");
      // A completion marker without a readable list still selects the replay.
      writeFileSync(join(temp, "event-files.txt.ok"), "");
      rmSync(join(temp, "event-files.txt"), { force: true });
      const output = join(temp, "output");
      writeFileSync(output, "");
      const orphan = spawnSync("bash", ["-c", script], {
        env: {
          PATH: process.env.PATH,
          RUNNER_TEMP: temp,
          GITHUB_OUTPUT: output,
          EVENT_NAME: "push",
          CHANGED_FILES: "",
        },
        encoding: "utf8",
      });
      expect(orphan.status, orphan.stderr).toBe(0);
      expect(readFileSync(output, "utf8")).toBe("node22=true\n");
      expect(pick("push", { push: "src/a.ts\nweb/b.ts\n" })).toBe("node22=false\n");
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });

  // Merge-queue mode: the token never meets PR code; only browser jobs defer.
  it("keeps merge-queue mode metadata-only and limited to the browser jobs", () => {
    const ci = readFileSync(join(dir, "ci.yml"), "utf8");
    const steps = job(ci, "queue-mode").split("\n      - ");
    const checkout = steps.findIndex((step) => step.includes("actions/checkout@"));
    expect(steps[checkout - 1]).toMatch(
      /if: github.event_name == 'pull_request'\n[\s\S]*"\$DEFER" != off/,
    );
    for (const step of steps.slice(checkout))
      expect(step).toMatch(/push'\n {8}continue-on-error: true\n {8}timeout-minutes: 2\n/);
    expect(job(ci, "scope")).toContain("needs: [pr-admission, queue-mode]\n");
    const deferred = /^(a11y|bundle-budget|lighthouse|kit-browser-(fixture|calendar|lifeline))$/;
    for (const id of [...ci.matchAll(/\n  ([\w-]+):\n    name:/g)].map((match) => match[1] ?? "")) {
      const condition = job(ci, id).match(/\n    if: ([^\n]+)\n/)?.[1] ?? "";
      expect(condition.includes("outputs.queued != 'true'"), id).toBe(deferred.test(id));
    }
    const queue = readFileSync(join(dir, "pr-size-queue.yml"), "utf8");
    expect(triggers(queue).trim()).toBe("merge_group:\n    types: [checks_requested]");
    expect(job(queue, "pr-size-queue")).toContain("name: pr-size-gate / gate\n");
    expect(readFileSync(join(dir, "pr-size.yml"), "utf8")).not.toContain("merge_group");
  });
});
