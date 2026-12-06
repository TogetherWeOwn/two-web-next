import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ciOkNeeds, expectedCiOkNeeds } from "./helpers/ci-ok-needs";

// ci/change-scope.sh decides whether the required `check` may fast-pass a PR
// (TOG-11811) and whether the browser/staging smoke may skip it. Every doubt
// must resolve to docs_only=false and skip_e2e=false. The script prints one
// `docs_only=<bool>` line and one `skip_e2e=<bool>` line.
const script = resolve("ci/change-scope.sh");
let repo: string;

function git(...args: string[]) {
  const result = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
}

function scope(rows: string[][], expected = rows.length, cwd = repo) {
  const list = join(cwd, "..", `pr-files-${Math.random().toString(36).slice(2)}.tsv`);
  writeFileSync(list, rows.map((row) => `${row.join("\t")}\n`).join(""));
  // The ceiling keeps git from finding a repository above the fixture root.
  const env = { ...process.env, GIT_CEILING_DIRECTORIES: dirname(repo), PR_SUITE_SCOPE: "true" };
  const result = spawnSync("bash", [script, list, String(expected)], {
    cwd,
    env,
    encoding: "utf8",
  });
  const lines = result.stdout.trim().split("\n");
  const verdict = (key: string) =>
    lines.find((line) => line.startsWith(`${key}=`))?.slice(key.length + 1);
  return {
    status: result.status,
    stdout: result.stdout.trim(),
    stderr: result.stderr,
    docsOnly: verdict("docs_only"),
    skipE2e: verdict("skip_e2e"),
    app: verdict("app"),
    worker: verdict("worker"),
    db: verdict("db"),
    full: verdict("full"),
    draft: verdict("draft"),
  };
}

beforeEach(() => {
  const root = mkdtempSync(
    join(process.env.PAPERCLIP_RUN_SCRATCH_DIR ?? tmpdir(), "change-scope-"),
  );
  repo = join(root, "repo");
  const files: Record<string, string> = {
    "README.md": "# readme\n",
    "docs/guide.md": "See docs/config.md.\n",
    "docs/config.md": "| KEY |\n",
    "ci/check-config-docs.mjs": 'readFileSync("docs/config.md")\n',
    "content/policy.md": "policy\n",
    "src/app.ts": "export {};\n",
    "test/app.test.ts": 'import { it } from "vitest";\n',
    "test/helpers/fixture.ts": "export {};\n",
    // Fixture-only names (absent from the real tree), so these verdicts prove
    // the script derives its imported set from the checked-out tree instead of
    // matching a hardcoded list: e2e/uses-imported.spec.ts imports
    // test/helpers/imported.ts two ways, while test/helpers/fixture.ts is only
    // named in a comment.
    "test/helpers/imported.ts": "export {};\n",
    "e2e/uses-imported.spec.ts":
      'import { a } from "../test/helpers/imported";\nimport { b } from "../test/helpers/imported.js";\n',
    "e2e/comment.spec.ts":
      '// parity lives in "test/helpers/fixture.ts" (unit-pinned); this spec proves the same path\n',
  };
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), body);
  }
  git("init", "-q");
  git("add", ".");
});

afterEach(() => rmSync(dirname(repo), { recursive: true, force: true }));

describe("change-scope gate", () => {
  it("fast-passes prose that nothing reads", () => {
    const result = scope([
      ["docs/guide.md", ""],
      ["README.md", ""],
      ["docs/new.md", ""],
    ]);
    expect(result.docsOnly).toBe("true");
    expect(result.skipE2e).toBe("true");
  });

  it("runs the suite for any code path", () => {
    const result = scope([
      ["docs/guide.md", ""],
      ["src/app.ts", ""],
    ]);
    expect(result.docsOnly).toBe("false");
    expect(result.skipE2e).toBe("false");
  });

  it("emits per-area verdicts for heavy-job gating", () => {
    const verdict = (rows: string[][]) => {
      const r = scope(rows);
      return { app: r.app, worker: r.worker, db: r.db, full: r.full, draft: r.draft };
    };
    expect(verdict([["src/app.ts", ""]])).toEqual({
      app: "true",
      worker: "false",
      db: "false",
      full: "true",
      draft: "false",
    });
    expect(
      verdict([
        ["wrangler.jsonc", ""],
        ["tail/worker.ts", ""],
      ]),
    ).toEqual({
      app: "false",
      worker: "true",
      db: "false",
      full: "false",
      draft: "false",
    });
    expect(verdict([["web/src/lib/Shell.svelte", ""]])).toEqual({
      app: "true",
      worker: "true",
      db: "false",
      full: "false",
      draft: "false",
    });
    expect(verdict([["drizzle/0001_init.sql", ""]])).toEqual({
      app: "false",
      worker: "false",
      db: "true",
      full: "false",
      draft: "false",
    });
    expect(
      verdict([
        ["docs/guide.md", ""],
        ["README.md", ""],
      ]),
    ).toEqual({
      app: "false",
      worker: "false",
      db: "false",
      full: "false",
      draft: "false",
    });
  });

  it("maps migration tooling under ci/ to db, not app", () => {
    for (const path of [
      "ci/check-migration-history.mjs",
      "ci/check-migration-history-selftest.mjs",
      "ci/check-migration-numbers.sh",
      "ci/check-snapshot-chain.mjs",
      "ci/check-snapshot-chain-selftest.mjs",
      "ci/db-migrate.mjs",
      "ci/db-migrate-selftest.mjs",
    ]) {
      const r = scope([[path, ""]]);
      expect({ app: r.app, db: r.db, full: r.full }, path).toEqual({
        app: "false",
        db: "true",
        full: "false",
      });
    }
    // Other ci/ tooling is still an app input.
    const other = scope([["ci/db-backup-selftest.sh", ""]]);
    expect({ app: other.app, db: other.db }).toEqual({ app: "true", db: "false" });
  });

  it.each(["ci/check-snapshot-chain.mjs", "ci/check-snapshot-chain-selftest.mjs"])(
    "keeps snapshot-chain tooling in db on either side of a rename (%s)",
    (path) => {
      for (const row of [
        [path, "docs/guide.md"],
        ["docs/guide.md", path],
      ]) {
        const r = scope([row]);
        expect({ app: r.app, db: r.db, full: r.full }, row.join(" <- ")).toEqual({
          app: "false",
          db: "true",
          full: "false",
        });
      }
    },
  );

  it("forces a full run on lockfiles, CI, shared config and itself", () => {
    for (const path of [
      "package-lock.json",
      "web/package-lock.json",
      "package.json",
      "biome.json",
      "tsconfig.json",
      "vitest.config.ts",
      ".github/workflows/ci.yml",
      "ci/change-scope.sh",
      "ci/e2e-test-helpers.mjs",
    ]) {
      expect(scope([[path, ""]]).full, path).toBe("true");
    }
  });

  it("selects standalone helpers and refuses mixed or ambiguous paths", () => {
    const helper = "ci/kit-css-evidence.mjs";
    expect(scope([[helper, ""]])).toMatchObject({ skipE2e: "true", full: "false" });
    for (const shared of ["ci/kit-css-collect.mjs", "src/app.ts", "package-lock.json"]) {
      expect(scope([[helper, shared]])).toMatchObject({ skipE2e: "false", full: "true" });
    }
    for (const rows of [
      [[helper, "", "extra"]],
      [
        [helper, ""],
        [helper, ""],
      ],
    ]) {
      expect(scope(rows)).toMatchObject({ full: "true", skipE2e: "false" });
    }
  });

  it("fails unknown paths closed to a full run", () => {
    expect(scope([["some-new-top-level-file", ""]]).full).toBe("true");
  });

  it("mirrors the draft flag without inferring it", () => {
    const prev = process.env.DRAFT;
    try {
      process.env.DRAFT = "true";
      const r = scope([["src/app.ts", ""]]);
      expect(r.draft).toBe("true");
      expect(r.app).toBe("true");
    } finally {
      if (prev === undefined) delete process.env.DRAFT;
      else process.env.DRAFT = prev;
    }
    expect(scope([["src/app.ts", ""]]).draft).toBe("false");
  });

  it("counts the old name of a rename", () => {
    expect(scope([["docs/app.md", "src/app.ts"]]).docsOnly).toBe("false");
  });

  it("treats a doc a gate reads as a gate input", () => {
    const result = scope([["docs/config.md", ""]]);
    expect(result.docsOnly).toBe("false");
    expect(result.stderr).toContain("ci/check-config-docs.mjs");
  });

  it("runs everything for a change to the secret-scan gate or its scripts", () => {
    // Workflow and script edits are never prose: a change to the required
    // gitleaks gate must not fast-pass `check` or skip the smoke.
    for (const path of [
      ".github/workflows/pr-gates.yml",
      ".github/scripts/gitleaks-scan.sh",
      ".github/scripts/test-gitleaks-scan.sh",
      ".gitleaks.toml",
      ".gitleaksignore",
    ]) {
      const result = scope([
        ["docs/guide.md", ""],
        [path, ""],
      ]);
      expect(result.docsOnly, path).toBe("false");
      expect(result.skipE2e, path).toBe("false");
    }
  });

  it("keeps Markdown outside docs/ in the suite", () => {
    expect(scope([["content/policy.md", ""]]).docsOnly).toBe("false");
  });

  it("fails closed on a truncated, empty or malformed list", () => {
    expect(scope([["docs/guide.md", ""]], 3001).docsOnly).toBe("false");
    expect(scope([]).docsOnly).toBe("false");
    expect(scope([["", ""]]).docsOnly).toBe("false");
    expect(scope([["test/app.test.ts", ""]], 3001).skipE2e).toBe("false");
    expect(scope([]).skipE2e).toBe("false");
    expect(scope([["", ""]]).skipE2e).toBe("false");
  });

  it("holds its verdict on large PRs (no SIGPIPE flip)", () => {
    const docs = Array.from({ length: 3000 }, (_, i) => [`docs/page-${i}.md`, ""]);
    expect(scope(docs).docsOnly).toBe("true");
    expect(scope([...docs.slice(1), ["src/app.ts", ""]]).docsOnly).toBe("false");
  });

  it("errors instead of passing when the tree cannot be searched", () => {
    const outside = mkdtempSync(join(dirname(repo), "not-a-repo-"));
    const result = scope([["docs/guide.md", ""]], 1, outside);
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe("");
  });
});

describe("skip_e2e verdict", () => {
  it("skips the smoke for test-only changes the journeys never execute", () => {
    const result = scope([
      ["test/app.test.ts", ""],
      ["test/helpers/fixture.ts", ""],
    ]);
    // Unit tests still run the required check: docs_only stays false.
    expect(result.docsOnly).toBe("false");
    expect(result.skipE2e).toBe("true");
  });

  it("runs the smoke for a test helper the e2e tree imports", () => {
    const result = scope([["test/helpers/imported.ts", ""]]);
    expect(result.docsOnly).toBe("false");
    expect(result.skipE2e).toBe("false");
    expect(result.app).toBe("true");
  });

  it("skips the smoke for a never-imported helper e2e only names in a comment", () => {
    const result = scope([["test/helpers/fixture.ts", ""]]);
    expect(result.docsOnly).toBe("false");
    expect(result.skipE2e).toBe("true");
    expect(result.app).toBe("true");
  });

  it("runs the smoke when an imported helper meets never-imported helpers", () => {
    const result = scope([
      ["test/app.test.ts", ""],
      ["test/helpers/fixture.ts", ""],
      ["test/helpers/imported.ts", ""],
    ]);
    expect(result.skipE2e).toBe("false");
  });

  it("counts both names of a rename against the imported set", () => {
    expect(scope([["test/helpers/imported.ts", "test/old-name.ts"]]).skipE2e).toBe("false");
    expect(scope([["test/new-name.ts", "test/helpers/imported.ts"]]).skipE2e).toBe("false");
    expect(scope([["test/new-name.ts", "test/old-name.ts"]]).skipE2e).toBe("true");
  });

  it("follows reachable helper chains and terminates on cycles", () => {
    for (const [path, source] of Object.entries({
      "test/helpers/imported.ts": 'export { app } from "../app";\n',
      "test/app.ts": 'import "./helpers/imported.js";\n',
      "test/helpers/unreachable.ts": 'import "../unreachable-leaf";\n',
      "test/unreachable-leaf.ts": "export {};\n",
    })) {
      writeFileSync(join(repo, path), source);
    }
    git("add", ".");
    expect(scope([["test/app.ts", ""]]).skipE2e).toBe("false");
    expect(scope([["test/unreachable-leaf.ts", ""]]).skipE2e).toBe("true");
  });

  it.each([
    ["extensionless", 'import { a } from "../test/helpers/variant";\n', "test/helpers/variant.ts"],
    ["js suffix", 'import { a } from "../test/helpers/variant.js";\n', "test/helpers/variant.ts"],
    ["backtick", "import(`../test/helpers/variant`);\n", "test/helpers/variant.ts"],
    ["split line", 'import { a } from\n  "../test/helpers/variant";\n', "test/helpers/variant.ts"],
    ["side effect", 'import "../test/helpers/variant";\n', "test/helpers/variant.ts"],
    ["require", 'const a = require("../test/helpers/variant.js");\n', "test/helpers/variant.ts"],
    ["re-export", 'export * from "../test/helpers/variant";\n', "test/helpers/variant.ts"],
    [
      "directory",
      'import { a } from "../test/helpers/variant";\n',
      "test/helpers/variant/index.ts",
    ],
    [
      "trailing-slash directory",
      'import { a } from "../test/helpers/variant/";\n',
      "test/helpers/variant/index.ts",
    ],
    ["declaration", 'import { a } from "../test/helpers/variant";\n', "test/helpers/variant.d.ts"],
  ])("runs the smoke for a %s import", (_label, source, helper) => {
    mkdirSync(dirname(join(repo, helper)), { recursive: true });
    writeFileSync(join(repo, helper), "export {};\n");
    writeFileSync(join(repo, "e2e/variant.spec.ts"), source);
    git("add", ".");
    expect(scope([[helper, ""]]).skipE2e).toBe("false");
  });

  it.each([
    "import(`../test/helpers/${helper}`);\n",
    'import "../test/helpers/import\\u0065d";\n',
    "const path = `../test/helpers/${helper}`; import(path);\n",
    'const path = "../test/helpers/import\\u0065d"; import(path);\n',
    "const path = `./${helper}`; import(path);\n",
    "import(`../test/helpers/${\n  helper,\n}`);\n",
    "const path = `../test/helpers/${\n  helper,\n}`;\n",
    "const path = pick(); import(path);\n",
    'import(("../test/helpers/variant") + "iant");\n',
  ])("fails closed on an opaque module path: %s", (source) => {
    writeFileSync(join(repo, "e2e/opaque.spec.ts"), source);
    git("add", ".");
    expect(scope([["test/helpers/fixture.ts", ""]]).skipE2e).toBe("false");
  });

  it.each(
    ["import", "require"].flatMap((keyword) =>
      [
        "/**/",
        "// comment\n",
        "// comment\r\n",
        "// comment\r",
        "// comment\u2028",
        "// comment\u2029",
      ].map((gap) => [keyword, gap]),
    ),
  )("fails closed on a comment-split computed %s call (%j)", (keyword, gap) => {
    writeFileSync(
      join(repo, "e2e/computed.spec.ts"),
      `function pick() { return ".." + "/test/helpers/fixture"; }\nconst path = pick(); ${keyword}${gap}(path);\n`,
    );
    git("add", ".");
    expect(scope([["test/helpers/fixture.ts", ""]]).skipE2e).toBe("false");
  });

  it.each(
    ['"', "'"].flatMap((quote) =>
      ["\n", "\r\n", "\r", "\u2028", "\u2029"].map((newline) => [quote, newline]),
    ),
  )("fails closed on a continued static specifier (%j, %j)", (quote, newline) => {
    writeFileSync(
      join(repo, "e2e/continued.spec.ts"),
      `import ${quote}../test/helpers/\\${newline}fixture${quote};\n`,
    );
    git("add", ".");
    expect(scope([["test/helpers/fixture.ts", ""]]).skipE2e).toBe("false");
  });

  it.each(['"', "'"])("fails closed on a continued relative prefix (%j)", (quote) => {
    writeFileSync(
      join(repo, "e2e/continued.spec.ts"),
      `import ${quote}.\\\n./test/helpers/fixture${quote};\n`,
    );
    git("add", ".");
    expect(scope([["test/helpers/fixture.ts", ""]]).skipE2e).toBe("false");
  });

  it.each([
    'import("../test/helpers/" + name);\n',
    'const path = "../test/helpers/" + name; import(path);\n',
    'const path = "../test/" + name; import(path);\n',
    'const path = "../test/helpers/var" /* split */ + "iant";\n',
    'const path = "../test/helpers/var" // which helper\n  + "iant";\n',
    'const path = ("../test/helpers/var") + "iant";\n',
  ])("fails closed on a concatenated helper path: %s", (source) => {
    writeFileSync(join(repo, "e2e/concatenated.spec.ts"), source);
    git("add", ".");
    expect(scope([["test/helpers/fixture.ts", ""]]).skipE2e).toBe("false");
  });

  it("scans a long run of line comments after a helper path in linear time", () => {
    writeFileSync(
      join(repo, "e2e/comments.spec.ts"),
      `import "../test/helpers/imported";\n${"//".repeat(5000)}x\n`,
    );
    git("add", ".");
    const started = Date.now();
    expect(scope([["test/helpers/fixture.ts", ""]]).skipE2e).toBe("true");
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("keeps a literal dynamic import precise: only its target is imported", () => {
    writeFileSync(
      join(repo, "e2e/lazy.spec.ts"),
      'export const load = () => import("../test/helpers/imported.js");\n',
    );
    git("add", ".");
    expect(scope([["test/helpers/fixture.ts", ""]]).skipE2e).toBe("true");
    expect(scope([["test/helpers/imported.ts", ""]]).skipE2e).toBe("false");
  });

  it.each(
    ["import", "require"].flatMap((keyword) =>
      ["/**/", "// comment\n"].map((gap) => [keyword, gap]),
    ),
  )("keeps a comment-split literal %s call precise (%j)", (keyword, gap) => {
    writeFileSync(
      join(repo, "e2e/lazy.spec.ts"),
      `${keyword}${gap}("../test/helpers/imported.js");\n`,
    );
    git("add", ".");
    expect(scope([["test/helpers/fixture.ts", ""]]).skipE2e).toBe("true");
    expect(scope([["test/helpers/imported.ts", ""]]).skipE2e).toBe("false");
  });

  it("scans long module-call trivia in linear time", () => {
    writeFileSync(
      join(repo, "e2e/lazy.spec.ts"),
      `import${"/* trivia */".repeat(5000)}("../test/helpers/imported.js");\n`,
    );
    git("add", ".");
    const started = Date.now();
    expect(scope([["test/helpers/fixture.ts", ""]]).skipE2e).toBe("true");
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("does not parse continuation-like bytes in a binary screenshot as JS", () => {
    writeFileSync(
      join(repo, "e2e/screenshot.png"),
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0x5c, 0x0a]),
    );
    git("add", ".");
    expect(scope([["test/helpers/fixture.ts", ""]]).skipE2e).toBe("true");
    expect(scope([["test/helpers/imported.ts", ""]]).skipE2e).toBe("false");
  });

  it("does not mistake a computed file-reader string for a module import", () => {
    writeFileSync(join(repo, "e2e/reader.test.mjs"), "new URL(`./${file}`, import.meta.url);\n");
    git("add", ".");
    expect(scope([["test/helpers/fixture.ts", ""]]).skipE2e).toBe("true");
  });

  it("counts deleted helpers against their old import paths", () => {
    rmSync(join(repo, "test/helpers/imported.ts"));
    git("add", "-A");
    expect(scope([["test/helpers/imported.ts", ""]]).skipE2e).toBe("false");
    expect(scope([["test/new-name.ts", "test/helpers/imported.ts"]]).skipE2e).toBe("false");
  });

  it("skips helpers when the checked-out tree has no e2e directory", () => {
    rmSync(join(repo, "e2e"), { recursive: true });
    git("add", "-A");
    expect(scope([["test/helpers/imported.ts", ""]]).skipE2e).toBe("true");
  });

  it.each(["test/helpers/imported.ts", "test/helpers/fixture.ts"])(
    "preserves docs_only and every area verdict for %s",
    (helper) => {
      const r = scope([[helper, ""]]);
      expect([r.docsOnly, r.app, r.worker, r.db, r.full, r.draft]).toEqual([
        "false",
        "true",
        "false",
        "false",
        "false",
        "false",
      ]);
    },
  );

  it("does not match a helper whose name only shares an imported prefix", () => {
    expect(scope([["test/helpers/imported-extra.ts", ""]]).skipE2e).toBe("true");
  });

  it("fails closed for an exotic changed helper name", () => {
    expect(scope([["test/helpers/foo bar.ts", ""]]).skipE2e).toBe("false");
  });

  it("fails closed when git cannot search the import tree", () => {
    const outside = mkdtempSync(join(dirname(repo), "not-a-repo-"));
    mkdirSync(join(outside, "e2e"));
    // git grep exits 128 here: there is an e2e tree but no searchable repo.
    const result = scope([["test/helpers/fixture.ts", ""]], 1, outside);
    expect(result.status).toBe(0);
    expect(result.skipE2e).toBe("false");
  });

  it("skips the smoke for mixed docs and test changes", () => {
    const result = scope([
      ["docs/guide.md", ""],
      ["test/app.test.ts", ""],
      ["README.md", ""],
    ]);
    expect(result.skipE2e).toBe("true");
  });

  it("skips the smoke for a doc a gate reads: an input to check, not to journeys", () => {
    const result = scope([["docs/config.md", ""]]);
    expect(result.docsOnly).toBe("false");
    expect(result.skipE2e).toBe("true");
  });

  it("runs the smoke when a test change meets any web-affecting path", () => {
    for (const path of [
      "src/app.ts",
      "assets/islands/rsvp-button.js",
      "public/styles.css",
      "content/policy.md",
      "e2e/admin.spec.ts",
      "web/src/lib/Shell.svelte",
      "wrangler.jsonc",
      "bin/smoke.mjs",
      "ci/check-config-docs.mjs",
      "drizzle/0001_init.sql",
      "package.json",
      "vitest.config.ts",
    ]) {
      expect(
        scope([
          ["test/app.test.ts", ""],
          [path, ""],
        ]).skipE2e,
        path,
      ).toBe("false");
    }
  });

  it("counts both names of a rename for the smoke verdict", () => {
    // A journey moved into test/ is still observed through its old name.
    expect(scope([["test/journey.ts", "e2e/journey.ts"]]).skipE2e).toBe("false");
    // Code moved out of test/ starts being observed through its new name.
    expect(scope([["src/journey.ts", "test/journey.ts"]]).skipE2e).toBe("false");
    // Prose renamed inside docs/ or into the unit tree skips.
    expect(scope([["docs/renamed.md", "docs/guide.md"]]).skipE2e).toBe("true");
    expect(scope([["test/renamed.test.ts", "test/app.test.ts"]]).skipE2e).toBe("true");
  });

  it("fails the smoke verdict closed on a truncated list", () => {
    const docs = Array.from({ length: 3000 }, (_, i) => [`docs/page-${i}.md`, ""]);
    expect(scope(docs).skipE2e).toBe("true");
    expect(scope(docs, 3001).skipE2e).toBe("false");
  });
});

describe("check job", () => {
  it("guards every heavy step behind the scope verdict", () => {
    const workflow = readFileSync(".github/workflows/ci.yml", "utf8");
    const check = workflow.split("\n  check:\n")[1]?.split(/\n  [\w-]+:\n/)[0] ?? "";
    const stepList = check.split("\n    steps:")[1] ?? "";
    const steps = stepList.split(/\n      - /).slice(1);
    expect(steps.length).toBeGreaterThan(10);
    const unguarded = steps.filter(
      (step) =>
        !step.includes("Docs-only fast pass") &&
        // Both prerequisite guards are deliberately unconditional.
        !step.startsWith("name: Require successful scope\n") &&
        !step.startsWith("name: Require successful dependency admission\n") &&
        !step.includes("needs.scope.outputs.docs_only != 'true'"),
    );
    expect(unguarded.map((step) => step.split("\n")[0])).toEqual([]);
  });
});

describe("ci heavy-job scope gates", () => {
  const ci = readFileSync(".github/workflows/ci.yml", "utf8");
  const jobBlock = (id: string) =>
    ci.split(new RegExp(`\\n  ${id}:\\n`))[1]?.split(/\n  [A-Za-z0-9_-]+:\n/)[0] ?? "";

  it("a11y runs on app or db inputs, never on drafts", () => {
    const block = jobBlock("a11y");
    expect(block).toMatch(/(^|\n)    needs: scope\n/);
    expect(block).toContain("needs.scope.outputs.draft != 'true'");
    expect(block).toContain("needs.scope.outputs.app == 'true'");
    expect(block).toContain("needs.scope.outputs.db == 'true'");
    expect(block).toContain("needs.scope.outputs.skip_ui_audits != 'true'");
  });

  it.each(["lighthouse", "bundle-budget"])("%s runs on app inputs, never on drafts", (id) => {
    const block = jobBlock(id);
    // lighthouse and bundle-budget put needs: first (no name: line above it).
    expect(block).toMatch(/(^|\n)    needs: scope\n/);
    expect(block).toContain("needs.scope.outputs.draft != 'true'");
    expect(block).toContain("needs.scope.outputs.app == 'true'");
    expect(block.includes("needs.scope.outputs.skip_ui_audits")).toBe(id === "lighthouse");
  });

  it("check still runs on every verdict and waits only for scope and dependency admission", () => {
    const block = jobBlock("check");
    expect(block).toMatch(/\n    needs: \[scope, dependency-admission\]\n/);
    expect(block).toMatch(/\n    if: \$\{\{ !cancelled\(\) \}\}\n/);
  });

  it("runs the adapter build, dry run and generated Worker fixture in required check", () => {
    const block = jobBlock("check");
    for (const [name, expected] of [
      [
        "Kit adapter build and local startup diagnostic (no deploy)",
        "node ci/check-worker-startup.mjs",
      ],
      [
        "Kit Worker bundle dry run (no deploy)",
        "working-directory: web\n        run: npm run preview:deploy -- --dry-run",
      ],
      [
        "Kit Worker runtime fixture (disposable Postgres, fake Discord)",
        "node ci/kit-worker-e2e.mjs",
      ],
    ]) {
      const step = block.split(`- name: ${name}\n`)[1]?.split("\n      - ")[0] ?? "";
      expect(step, name).toContain(expected);
      expect(step, name).toContain("needs.scope.outputs.app == 'true'");
      expect(step, name).toContain("needs.scope.outputs.worker == 'true'");
      expect(step, name).toContain("needs.scope.outputs.draft != 'true'");
    }
  });

  it("docs-links runs on every PR and ci-ok fails unless it passes", () => {
    const block = jobBlock("docs-links");
    expect(block).toMatch(/(^|\n)    needs: scope\n/);
    expect(block).toContain("!cancelled() && needs.scope.result == 'success'");
    expect(block).toContain("run: npm run docs:links");
    const guard = jobBlock("ci-ok").match(
      /- name: Require successful docs-links\n        env:\n          DOCS_LINKS_RESULT: \$\{\{ needs\.docs-links\.result \}\}\n        run: ([^\n]+)\n/,
    )?.[1];
    expect(guard, "docs-links guard must sit in ci-ok").toBeDefined();
    for (const [result, expected] of [
      ["success", 0],
      ["failure", 1],
      ["cancelled", 1],
      ["skipped", 1],
      ["", 1],
    ] as const) {
      const run = spawnSync("bash", ["-c", guard ?? "exit 99"], {
        env: { DOCS_LINKS_RESULT: result },
        encoding: "utf8",
      });
      expect(run.status, `docs-links result ${result || "missing"}`).toBe(expected);
    }
  });

  it("ci-ok fails unless the Node 22 compatibility leg passes", () => {
    const guard = jobBlock("ci-ok").match(
      /- name: Require successful Node 22 compatibility leg\n        env:\n          NODE22_COMPAT_RESULT: \$\{\{ needs\.node22-compat\.result \}\}\n        run: ([^\n]+)\n/,
    )?.[1];
    expect(guard, "node22-compat guard must sit in ci-ok").toBeDefined();
    for (const [result, expected] of [
      ["success", 0],
      ["failure", 1],
      ["cancelled", 1],
      ["skipped", 1],
      ["", 1],
    ] as const) {
      const run = spawnSync("bash", ["-c", guard ?? "exit 99"], {
        env: { NODE22_COMPAT_RESULT: result },
        encoding: "utf8",
      });
      expect(run.status, `node22-compat result ${result || "missing"}`).toBe(expected);
    }
  });

  it("ci-ok aggregates every gated job and fails closed on scope", () => {
    const block = jobBlock("ci-ok");
    expect(ciOkNeeds(block)).toEqual(expectedCiOkNeeds());
    expect(block).toMatch(/\n    if: \$\{\{ !cancelled\(\) \}\}\n/);
    expect(block).toContain("SCOPE_RESULT: ${{ needs.scope.result }}");
    expect(block).toContain("CHECK_RESULT: ${{ needs.check.result }}");
  });

  it("check fails when scope did not succeed, as its first and unconditional step", () => {
    const steps = jobBlock("check").split("\n    steps:\n")[1] ?? "";
    // No `if:` between the step name and its env: it runs on every verdict.
    const guard = steps.match(
      /^      - name: Require successful scope\n        env:\n          SCOPE_RESULT: \$\{\{ needs\.scope\.result \}\}\n        run: ([^\n]+)\n/,
    )?.[1];
    expect(guard, "scope guard must be check's first, unconditional step").toBeDefined();
    // `scope` is not a required check: a red scope must not leave `check` green.
    for (const [result, expected] of [
      ["success", 0],
      ["failure", 1],
      ["cancelled", 1],
      ["skipped", 1],
      ["", 1],
    ] as const) {
      const run = spawnSync("bash", ["-c", guard ?? "exit 99"], {
        env: { SCOPE_RESULT: result },
        encoding: "utf8",
      });
      expect(run.status, `scope result ${result || "missing"}`).toBe(expected);
    }
  });

  it("ci-ok rejects scope outputs that are not exactly true or false", () => {
    const aggregate = jobBlock("ci-ok").split("- name: Aggregate change-gated conclusions\n")[1];
    const body = aggregate?.split("\n        run: |\n")[1] ?? "";
    const script = body
      .split("\n")
      .map((line) => line.replace(/^ {10}/, ""))
      .join("\n");
    const ok: Record<string, string> = {
      SCOPE_RESULT: "success",
      FULL: "false",
      APP: "false",
      WORKER: "false",
      DB: "false",
      DRAFT: "false",
      DOCS_ONLY: "false",
      SKIP_UI_AUDITS: "false",
      CHECK_RESULT: "success",
      KIT_BROWSER_RESULT: "skipped",
      KIT_CALENDAR_RESULT: "skipped",
      KIT_LIFELINE_RESULT: "skipped",
      KIT_LIFELINE_ARTIFACT_ID: "",
      A11Y_RESULT: "skipped",
      LIGHTHOUSE_RESULT: "skipped",
      BUDGET_RESULT: "skipped",
    };
    const status = (env: Record<string, string>) =>
      spawnSync("bash", ["-c", script], { env, encoding: "utf8" }).status;
    expect(status(ok)).toBe(0);
    for (const key of ["FULL", "APP", "WORKER", "DB", "DRAFT", "DOCS_ONLY", "SKIP_UI_AUDITS"]) {
      expect(status({ ...ok, [key]: "" }), `${key} empty`).toBe(1);
      expect(status({ ...ok, [key]: "maybe" }), `${key} not a boolean`).toBe(1);
    }
    expect(status({ ...ok, SCOPE_RESULT: "failure" })).toBe(1);
    // A selected area whose job was skipped must not read green.
    expect(status({ ...ok, APP: "true" })).toBe(1);
    // Queued PR heads may skip, never fail, the deferred jobs; reuse needs a push draft.
    const queued = { ...ok, FULL: "true", QUEUED: "true", GITHUB_EVENT_NAME: "pull_request" };
    const reused = { ...ok, REUSED: "true", DRAFT: "true", GITHUB_EVENT_NAME: "push" };
    expect([status(queued), status(reused)]).toEqual([0, 0]);
    const auditSkip = {
      ...ok,
      GITHUB_EVENT_NAME: "pull_request",
      FULL: "true",
      SKIP_UI_AUDITS: "true",
      BUDGET_RESULT: "success",
      KIT_BROWSER_RESULT: "success",
      KIT_CALENDAR_RESULT: "success",
      KIT_LIFELINE_RESULT: "success",
      KIT_LIFELINE_ARTIFACT_ID: "42",
    };
    expect(status(auditSkip)).toBe(0);
    for (const bad of [
      { ...queued, A11Y_RESULT: "failure" },
      { ...queued, GITHUB_EVENT_NAME: "merge_group" },
      { ...queued, DEFER: "off" },
      { ...reused, DRAFT: "false" },
      { ...reused, GITHUB_EVENT_NAME: "pull_request" },
      { ...auditSkip, SKIP_UI_AUDITS: "false" },
      { ...auditSkip, GITHUB_EVENT_NAME: "merge_group" },
      { ...auditSkip, GITHUB_EVENT_NAME: "push" },
      { ...auditSkip, GITHUB_EVENT_NAME: "schedule" },
      { ...auditSkip, A11Y_RESULT: "failure" },
      { ...auditSkip, LIGHTHOUSE_RESULT: "cancelled" },
      { ...auditSkip, BUDGET_RESULT: "skipped" },
      { ...auditSkip, KIT_BROWSER_RESULT: "skipped" },
    ]) {
      expect(status(bad), JSON.stringify(bad)).toBe(1);
    }
  });

  it("every check step respects the draft flag", () => {
    const workflow = readFileSync(".github/workflows/ci.yml", "utf8");
    const check = workflow.split("\n  check:\n")[1]?.split(/\n  [\w-]+:\n/)[0] ?? "";
    const steps = check.split("\n    steps:\n")[1]?.split(/\n      - /) ?? [];
    const draftSafeSteps = [
      "uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1",
      "name: Incident issue lifecycle fixtures",
      "name: State glyph assembler fixtures",
      "name: Tag capture guard fixtures",
    ];
    for (const name of draftSafeSteps) {
      const matches = steps.filter((step) => step.split("\n")[0] === name);
      expect(matches, `expected exactly one draft-safe step: ${name}`).toHaveLength(1);
      expect(matches[0]?.split("\n").filter((line) => /^        if:/.test(line))).toEqual([
        "        if: needs.scope.outputs.docs_only != 'true'",
      ]);
    }
    const heavyIfs = steps
      .filter((step) => !step.includes("Docs-only fast pass"))
      .filter((step) => !draftSafeSteps.includes(step.split("\n")[0] ?? ""))
      .flatMap((step) => step.split("\n").filter((line) => /^        if:/.test(line)));
    expect(heavyIfs.length).toBeGreaterThan(10);
    for (const line of heavyIfs) {
      expect(line).toContain("needs.scope.outputs.draft != 'true'");
    }
  });
});

describe("e2e scope gate", () => {
  const e2e = readFileSync(".github/workflows/e2e.yml", "utf8");
  const scopeJob = e2e.split("\n  scope:\n")[1]?.split(/\n  [\w-]+:\n/)[0] ?? "";
  const smoke = e2e.split("\n  browser-smoke:\n")[1] ?? "";

  it("mirrors the ci.yml docs-only gate instead of running unscoped", () => {
    expect(scopeJob).toContain('bash "$RUNNER_TEMP/trusted-scope/change-scope.sh"');
    expect(scopeJob).toContain("docs_only:");
    expect(scopeJob).toContain("skip_e2e:");
    expect(scopeJob).toContain("git show -s --format=%P HEAD");
    expect(smoke).toMatch(/\n    needs: \[scope, queue-mode\]\n/);
    expect(smoke).toContain("needs.scope.outputs.skip_e2e != 'true'");
  });

  it("keeps the pull_request trigger unfiltered so the workflow always reports", () => {
    const trigger = e2e.split(/\non:\n/)[1]?.split(/\n\S/)[0] ?? "";
    const prBlock = trigger.match(/(?:^|\n)  pull_request:[^\n]*((?:\n {4,}[^\n]*)*)/)?.[1] ?? "";
    expect(trigger).toMatch(/(^|\n)  pull_request:/);
    expect(prBlock).not.toMatch(/\b(paths|paths-ignore|branches|branches-ignore):/);
    // Drafts skip the smoke; undrafting re-runs via ready_for_review.
    expect(smoke).toContain("github.event.pull_request.draft != true");
    expect(trigger).toMatch(/(^|\n)  schedule:\n/);
  });

  it("keeps GitHub fallbacks for scope and verdict and requires only the verdict", () => {
    const verdict = e2e.split("\n  e2e-ok:\n")[1] ?? "";
    expect(scopeJob).toMatch(/^      && vars\.CI_BLACKSMITH_2VCPU \|\| 'ubuntu-latest' }}$/m);
    expect(verdict).toMatch(/^      && vars\.CI_BLACKSMITH_2VCPU \|\| 'ubuntu-latest' }}$/m);
    // browser-smoke is not a required check: CONTRIBUTING names exactly
    // ci-ok, gitleaks, e2e-ok and pr-lint, so a docs-only or test-only skip
    // never blocks a merge.
    const section =
      readFileSync("CONTRIBUTING.md", "utf8")
        .split("### Branch protection and required checks")[1]
        ?.split(/\n#{2,3} /)[0] ?? "";
    expect(section).not.toContain("browser-smoke");
  });
});

describe("e2e-ok aggregator (required check)", () => {
  const e2e = readFileSync(".github/workflows/e2e.yml", "utf8");
  const agg = e2e.split("\n  e2e-ok:\n")[1] ?? "";
  const smoke = e2e.split("\n  browser-smoke:\n")[1]?.split(/\n  [\w-]+:\n/)[0] ?? "";

  it("runs unless its run was cancelled and depends on both scope and the smoke", () => {
    expect(agg).toMatch(/\n    needs: \[scope, browser-smoke, queue-mode\]\n/);
    expect(agg).toMatch(/\n    if: \$\{\{ !cancelled\(\) \}\}\n/);
  });

  it("defers the smoke to the merge queue only on a queued pull request", () => {
    expect(smoke).toContain(
      "&& !(needs.queue-mode.result == 'success' && needs.queue-mode.outputs.queued == 'true') }}",
    );
    expect(agg).toContain(
      "needs.queue-mode.result == 'success' && needs.queue-mode.outputs.queued == 'true' }}",
    );
    expect(agg).toContain('elif [ "$QUEUED" = true ]; then [ "${DEFER:-}" != off ] || {');
  });

  it("fails on a failed scope and on a failed or cancelled smoke", () => {
    expect(agg).toContain('[ "$SCOPE" = success ] || {');
    expect(agg).toContain('*) echo "browser-smoke result: $SMOKE"; exit 1 ;;');
  });

  it("passes a skipped smoke only on an explicit scope verdict or a draft", () => {
    expect(agg).toContain("SKIP_E2E: ${{ needs.scope.outputs.skip_e2e }}");
    expect(agg).toContain('if [ "$SKIP_E2E" = true ] || [ "$DRAFT" = true ]; then');
    expect(agg).toContain('else echo "browser-smoke skipped without a scope verdict"; exit 1; fi');
  });
});

describe("e2e-staging scope gate", () => {
  const staging = readFileSync(".github/workflows/e2e-staging.yml", "utf8");
  const scopeJob = staging.split("\n  scope:\n")[1]?.split(/\n  [\w-]+:\n/)[0] ?? "";
  const journeys = staging.split("\n  staging-journeys:\n")[1] ?? "";

  it("mirrors the e2e.yml docs-only gate without PR context", () => {
    // No PR files API here: workflow_run + workflow_dispatch carry no pull
    // request, so the scope job diffs the deployed head SHA against its
    // parent and feeds ci/change-scope.sh the same TSV shape.
    expect(scopeJob).toContain("bash ci/change-scope.sh");
    expect(scopeJob).toContain("docs_only:");
    expect(scopeJob).toContain("skip_e2e:");
    expect(scopeJob).not.toContain("pulls/$PR_NUMBER/files");
    expect(scopeJob).toContain("node ci/staging-provenance.mjs candidate");
    expect(scopeJob).toContain("steps.candidate.outputs.sha");
    expect(scopeJob).not.toContain("workflow_run.head_sha");
    expect(scopeJob).toContain("git diff --name-status");
    expect(journeys).toMatch(/\n    needs: scope\n/);
    expect(journeys).toMatch(/needs\.scope\.outputs\.skip_e2e != 'true'/);
  });

  it("keeps the deploy trigger intact and dispatches always running", () => {
    expect(staging).toMatch(/(^|\n)  workflow_run:\n/);
    expect(staging).toMatch(/(^|\n)  workflow_dispatch:\n/);
    expect(scopeJob).toContain("github.event_name == 'workflow_dispatch'");
    expect(scopeJob).toContain("github.event.workflow_run.head_branch == 'main'");
    expect(journeys).toContain("github.event_name == 'workflow_dispatch'");
  });

  it("stays on standard hosted runners and gates no required check", () => {
    expect(scopeJob).toMatch(/\n    runs-on: ubuntu-latest\n/);
    expect(journeys).toMatch(/\n    runs-on: ubuntu-latest\n/);
    // staging-journeys is post-deploy evidence, not a merge gate: CONTRIBUTING
    // names exactly ci-ok, gitleaks, e2e-ok and pr-lint, so a docs-only or
    // test-only skip never blocks a merge.
    const section =
      readFileSync("CONTRIBUTING.md", "utf8")
        .split("### Branch protection and required checks")[1]
        ?.split(/\n#{2,3} /)[0] ?? "";
    expect(section).not.toContain("staging-journeys");
  });
});

describe("deploy post-deploy smoke scope", () => {
  const deploy = readFileSync(".github/workflows/deploy.yml", "utf8");
  const scopeStep =
    deploy.match(
      /      - name: Scope post-deploy smoke to web-affecting changes\n(?:        .*\n|          .*\n)+/,
    )?.[0] ?? "";
  const publicSmoke = deploy.split("      - name: Smoke test staging public routes\n")[1] ?? "";
  const jsonSmoke = deploy.split("      - name: Smoke test staging event JSON contract\n")[1] ?? "";

  it("scopes both smoke steps to web-affecting deploys without PR context", () => {
    // The job checks out the deployed SHA, so the scope step diffs HEAD
    // against its parent in the e2e-staging TSV shape; a deploy with no
    // parent fails closed and runs the smoke instead of failing the deploy.
    expect(deploy).toContain("fetch-depth: 2");
    expect(scopeStep).toContain('git rev-parse --verify --quiet "HEAD~1"');
    expect(scopeStep).toContain("bash ci/change-scope.sh");
    expect(scopeStep).toContain("git diff --name-status");
    expect(scopeStep).toContain("id: smoke-scope");
    expect(publicSmoke).toMatch(/^        if: steps\.smoke-scope\.outputs\.skip_e2e != 'true'$/m);
    expect(jsonSmoke).toMatch(/^        if: steps\.smoke-scope\.outputs\.skip_e2e != 'true'$/m);
  });

  it("keeps the deploy itself and its gates unscoped", () => {
    // The scope step sits after the Cloudflare mutations, and nothing gates
    // the deploy steps or the staging-deploy-gate re-verifications on it.
    const scopeIndex = deploy.indexOf("Scope post-deploy smoke");
    const deployIndex = deploy.indexOf("Deploy to Cloudflare Workers");
    expect(scopeIndex).toBeGreaterThan(deployIndex);
    expect(deploy).not.toMatch(/needs\.smoke-scope/);
    expect(deploy.match(/node ci\/staging-deploy-gate\.mjs/g)?.length).toBeGreaterThan(1);
  });
});

describe("changed-path fixture matrix", () => {
  it("fast-passes docs-only PRs", () => {
    const result = scope([
      ["docs/guide.md", ""],
      ["README.md", ""],
    ]);
    expect(result.docsOnly).toBe("true");
    expect(result.skipE2e).toBe("true");
  });

  it("runs the full suite for code PRs", () => {
    const result = scope([
      ["docs/guide.md", ""],
      ["src/app.ts", ""],
    ]);
    expect(result.docsOnly).toBe("false");
    expect(result.skipE2e).toBe("false");
  });

  // Island sources, built outputs, stylesheets, fonts, icons and the manifest
  // are executed or asserted by the suite (binder tests, bundle-budget drift,
  // a11y resource errors, e2e clicks), so asset-only PRs must run everything.
  const assetOnly = [
    "assets/islands/rsvp-button.js",
    "assets/styles.css",
    "public/islands/rsvp-button.js",
    "public/styles.css",
    "public/event-theme.css",
    "public/fonts/mona-sans-latin-var.woff2",
    "public/icons/icon-192.png",
    "public/site.webmanifest",
    "public/logo.svg",
    "public/favicon.ico",
    "src/islands/contracts.ts",
  ];
  it.each(assetOnly.map((path) => [path] as [string]))(
    "runs the full suite for island-asset path %s",
    (path) => {
      const result = scope([[path, ""]]);
      expect(result.docsOnly).toBe("false");
      expect(result.skipE2e).toBe("false");
    },
  );

  it("counts an asset source renamed into docs/ as code", () => {
    const result = scope([["docs/rsvp-button.md", "assets/islands/rsvp-button.js"]]);
    expect(result.docsOnly).toBe("false");
    expect(result.skipE2e).toBe("false");
  });
});

// The hermetic backup fixture suites run inside the required `check` job. They
// are fixtures (fake pg_dump, R2 and clients on local disk), so a green run
// proves the transport, custody and refusal logic, not a live restore.
describe("backup selftest wiring", () => {
  const ci = readFileSync(".github/workflows/ci.yml", "utf8");
  const check = ci.split("\n  check:\n")[1]?.split(/\n  [\w-]+:\n/)[0] ?? "";
  const steps = check.split("\n    steps:\n")[1]?.split(/\n      - /) ?? [];
  const selftests = [
    "bash ci/backup-integrity-selftest",
    "python3 ci/backup-target-selftest",
    "bash ci/db-backup-argv-selftest.sh",
    "python3 ci/backup-manifest-admission-selftest",
    "python3 ci/backup-restore-proof/selftest.py",
    "bash ci/db-backup-retention-plan-selftest.sh",
  ];
  const gate =
    "if: (needs.scope.outputs.docs_only != 'true' && needs.scope.outputs.draft != 'true') && (needs.scope.outputs.full == 'true' || needs.scope.outputs.app == 'true')";

  it.each(selftests)("check runs `%s` exactly once under the app/full gate", (command) => {
    const matching = steps.filter((step) =>
      step.split("\n").some((line) => line === `        run: ${command}`),
    );
    expect(matching).toHaveLength(1);
    const lines = (matching[0] ?? "").split("\n");
    expect(lines.filter((line) => line.startsWith("        if:"))).toEqual([`        ${gate}`]);
  });

  it("lets no backup step swallow a failure", () => {
    const backup = steps.filter((step) => selftests.some((command) => step.includes(command)));
    expect(backup).toHaveLength(selftests.length);
    for (const step of backup) {
      const body = step
        .split("\n")
        .filter((line) => !line.startsWith("        if:"))
        .join("\n");
      expect(body).not.toMatch(/continue-on-error|\|\||set \+e|; *true\b/);
    }
  });

  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)],
    );
  const inputs = [
    "bin/db-backup.sh",
    "ci/db-backup-argv-selftest.sh",
    ...walk("bin/backup"),
    ...readdirSync("ci")
      .filter((name) => name.startsWith("backup-"))
      .flatMap((name) => {
        const path = join("ci", name);
        return statSync(path).isDirectory() ? walk(path) : [path];
      }),
  ];

  it("finds the backup inputs it is about to check", () => {
    expect(inputs).toEqual(
      expect.arrayContaining([
        "bin/db-backup.sh",
        "bin/backup/integrity-helper",
        "ci/backup-integrity-selftest",
        "ci/backup-restore-proof/selftest.py",
        "ci/db-backup-argv-selftest.sh",
      ]),
    );
  });

  it.each(inputs.map((path) => [path] as [string]))("%s selects the app area", (path) => {
    const result = scope([[path, ""]]);
    expect(result.docsOnly).toBe("false");
    expect(result.app).toBe("true");
    expect(result.draft).toBe("false");
  });

  it("selects the app area when a backup input is renamed away", () => {
    const result = scope([["docs/old-backup.md", "bin/backup/integrity-helper"]]);
    expect(result.docsOnly).toBe("false");
    expect(result.app).toBe("true");
  });
});

// The QA artifact scrubber is a privacy gate: its offline regressions must run
// inside the required `check` job, never as an optional extra.
describe("scrub selftest wiring", () => {
  const ci = readFileSync(".github/workflows/ci.yml", "utf8");
  const check = ci.split("\n  check:\n")[1]?.split(/\n  [\w-]+:\n/)[0] ?? "";
  const steps = check.split("\n    steps:\n")[1]?.split(/\n      - /) ?? [];
  const command = "python3 ci/scrub-qa-token-selftest";
  const gate =
    "if: (needs.scope.outputs.docs_only != 'true' && needs.scope.outputs.draft != 'true') && (needs.scope.outputs.full == 'true' || needs.scope.outputs.app == 'true')";

  it("check runs the scrub selftest exactly once under the app/full gate", () => {
    const matching = steps.filter((step) =>
      step.split("\n").some((line) => line === `        run: ${command}`),
    );
    expect(matching).toHaveLength(1);
    const lines = (matching[0] ?? "").split("\n");
    expect(lines.filter((line) => line.startsWith("        if:"))).toEqual([`        ${gate}`]);
  });

  it("lets no scrub step swallow a failure", () => {
    const scrub = steps.filter((step) => step.includes(command));
    expect(scrub).toHaveLength(1);
    for (const step of scrub) {
      const body = step
        .split("\n")
        .filter((line) => !line.startsWith("        if:"))
        .join("\n");
      expect(body).not.toMatch(/continue-on-error|\|\||set \+e|; *true\b/);
    }
  });

  it.each([["ci/scrub-qa-token.py"], ["ci/scrub-qa-token-selftest"]] as [string][])(
    "%s selects the app area",
    (path) => {
      const result = scope([[path, ""]]);
      expect(result.docsOnly).toBe("false");
      expect(result.app).toBe("true");
      expect(result.draft).toBe("false");
    },
  );
});

describe("scope token boundary and verdict validation", () => {
  // The five PR workflows that classify a pull request before gating on the
  // verdict. In each one the token may only fetch inputs (the changed-file
  // list plus the scope scripts at the base under test); the step that runs
  // a script holds no token and publishes only validated verdicts.
  const workflows = [
    { file: "ci.yml", scriptName: "change-scope.sh" },
    { file: "e2e.yml", scriptName: "change-scope.sh" },
    { file: "backup-restore-proof.yml", scriptName: "change-scope.sh" },
    { file: "backup-bootstrap-selftest.yml", scriptName: "path-scope.sh" },
    { file: "featured-offline-proof.yml", scriptName: "path-scope.sh" },
  ] as const;

  const scopeJob = (file: string) => {
    const text = readFileSync(`.github/workflows/${file}`, "utf8");
    return text.split("\n  scope:\n")[1]?.split(/\n  [\w-]+:\n/)[0] ?? "";
  };
  const stepsOf = (job: string) => job.split("\n    steps:\n")[1]?.split(/\n      - /) ?? [];
  const classifyStep = (file: string) =>
    stepsOf(scopeJob(file)).find((step) => step.includes("id: scope")) ?? "";

  it.each(workflows)(
    "$file holds the token only in a fetch step that runs no code",
    ({ file, scriptName }) => {
      const steps = stepsOf(scopeJob(file));
      const tokenSteps = steps.filter((step) => /^\s*(GH_TOKEN|GITHUB_TOKEN):/m.test(step));
      expect(tokenSteps).toHaveLength(1);
      const fetch = tokenSteps[0] ?? "";
      expect(fetch).toContain("pull_request.base.sha");
      expect(fetch).toContain(`ci/${scriptName}`);
      expect(fetch).toMatch(
        file === "ci.yml" || file === "e2e.yml"
          ? /contents\/[^\s"]+\?ref=\$script_ref"/
          : /contents\/[^\s"]+\?ref=\$BASE_SHA"/,
      );
      expect(fetch).toContain(
        file === "ci.yml" || file === "e2e.yml"
          ? "git show -s --format=%P HEAD"
          : "pulls/$PR_NUMBER/files",
      );
      expect(fetch).not.toMatch(/\b(bash|node|python3?)\s/);
      expect(fetch).not.toContain("GITHUB_OUTPUT");
    },
  );

  it.each(["ci.yml", "e2e.yml"])("%s diffs and classifies against a verified base", (file) => {
    git("config", "user.name", "Scope Fixture");
    git("config", "user.email", "scope@example.test");
    git("commit", "-qm", "base");
    git("branch", "base");
    git("switch", "-qc", "topic");
    git("mv", "src/app.ts", "docs/moved.md");
    git("commit", "-qm", "rename");
    git("switch", "base");
    writeFileSync(join(repo, "docs", "base-only.md"), "Only on the base branch.\n");
    git("add", "docs/base-only.md");
    git("commit", "-qm", "advance base");
    git("merge", "--no-ff", "-qm", "merge", "topic");

    const runnerTemp = dirname(repo);
    const fetch = stepsOf(scopeJob(file)).find((step) => step.includes("GH_TOKEN:"));
    const diff = fetch?.split("        run: |\n")[1]?.split("          mkdir -p")[0];
    expect(diff).toBeDefined();
    const parents = spawnSync("git", ["show", "-s", "--format=%P", "HEAD"], {
      cwd: repo,
      encoding: "utf8",
    });
    expect(parents.status, parents.stderr).toBe(0);
    const [base, head] = parents.stdout.trim().split(" ");
    // The event can report a base that GitHub has since advanced past.
    const staleBase = spawnSync("git", ["rev-parse", "HEAD^1^1"], { cwd: repo, encoding: "utf8" });
    expect(staleBase.status, staleBase.stderr).toBe(0);
    const stale = staleBase.stdout.trim();
    // A fake gh answers the two compare calls: base.sha...merge base, then
    // merge base...base branch tip. An empty answer is a failed API call.
    const bin = join(runnerTemp, "fake-bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(bin, "gh"),
      [
        "#!/usr/bin/env bash",
        'echo "$2" >> "$RUNNER_TEMP/gh-calls"',
        'case "$2" in *...heads/main?per_page=1) out="$GH_TIP" ;; *) out="$GH_NEWER" ;; esac',
        '[ -n "$out" ] || exit 1',
        'echo "$out"',
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const rows = join(runnerTemp, "pr-files.tsv");
    const ref = join(runnerTemp, "script-ref");
    const calls = join(runnerTemp, "gh-calls");
    const renamed = "docs/moved.md\tsrc/app.ts\n";
    for (const [baseSha, headSha, newer, tip, expected, expectedRef] of [
      [base, head, "", "", renamed, base],
      [stale, head, "ahead", "identical", renamed, base],
      [stale, head, "ahead", "ahead", renamed, base],
      [stale, head, "ahead", "behind", "", stale],
      [stale, head, "ahead", "diverged", "", stale],
      [stale, head, "diverged", "identical", "", stale],
      [stale, head, "ahead", "", "", stale],
      [stale, head, "", "identical", "", stale],
      [base, base, "", "", "", base],
    ]) {
      rmSync(calls, { force: true });
      const result = spawnSync(
        "bash",
        ["-c", `${diff ?? ""}printf '%s\\n' "$script_ref" > "$RUNNER_TEMP/script-ref"\n`],
        {
          cwd: repo,
          env: {
            PATH: `${bin}:${process.env.PATH}`,
            RUNNER_TEMP: runnerTemp,
            REPO: "owner/repo",
            BASE_SHA: baseSha,
            BASE_REF: "main",
            HEAD_SHA: headSha,
            GH_NEWER: newer,
            GH_TIP: tip,
          },
          encoding: "utf8",
        },
      );
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(rows, "utf8")).toBe(expected);
      expect(readFileSync(ref, "utf8")).toBe(`${expectedRef}\n`);
      // Only a merge onto a newer base asks the API anything.
      const asked = existsSync(calls) ? readFileSync(calls, "utf8") : "";
      if (baseSha === stale && headSha === head) {
        expect(asked).toBe(
          `repos/owner/repo/compare/${stale}...${base}?per_page=1\nrepos/owner/repo/compare/${base}...heads/main?per_page=1\n`,
        );
      } else {
        expect(asked).toBe("");
      }
      if (file === "ci.yml") {
        const kept = join(runnerTemp, "pr-diff-base");
        const keptBase = existsSync(kept) ? readFileSync(kept, "utf8").trim() : "";
        expect(keptBase).toBe(expected ? base : "");
        rmSync(kept, { force: true });
      }
    }
  });

  it.each(workflows)(
    "$file classifies token-free with the base-branch script",
    ({ file, scriptName }) => {
      const classify = classifyStep(file);
      expect(classify, "classify step exists").not.toBe("");
      expect(classify).toContain(`bash "$RUNNER_TEMP/trusted-scope/${scriptName}"`);
      expect(classify).not.toContain(`bash ci/${scriptName}`);
      expect(classify).not.toMatch(/^\s*(GH_TOKEN|GITHUB_TOKEN):/m);
      expect(classify).not.toContain("secrets.");
      // The script's stdout lands in a verdict file first; only lines the step
      // validated are re-emitted into $GITHUB_OUTPUT.
      expect(classify).toContain('> "$RUNNER_TEMP/scope-verdict.txt"');
      expect(classify).toMatch(/failing closed/);
    },
  );

  it.each(workflows)(
    "$file runs no PR-tree script at or before classification",
    ({ file, scriptName }) => {
      const steps = stepsOf(scopeJob(file));
      const fetchIndex = steps.findIndex((step) => /^\s*(GH_TOKEN|GITHUB_TOKEN):/m.test(step));
      const classifyIndex = steps.findIndex((step) => step.includes("id: scope"));
      expect(fetchIndex, "fetch step exists").toBeGreaterThanOrEqual(0);
      expect(classifyIndex, "fetch precedes classify").toBeGreaterThan(fetchIndex);
      // Anything that executes the checked-out tree (for example the
      // path-scope selftest of the PR copy) must sit after classification,
      // so it cannot reach the token step's environment or the verdict.
      for (const step of steps.slice(0, classifyIndex + 1)) {
        expect(step).not.toContain(`bash ci/${scriptName}`);
        expect(step).not.toMatch(/\bnode\s+ci\//);
      }
    },
  );

  const classifyScript = (file: string) => {
    const body = classifyStep(file).split("        run: |\n")[1] ?? "";
    return body
      .split("\n")
      .map((line) => line.replace(/^ {10}/, ""))
      .join("\n");
  };

  function runClassify(opts: {
    file: string;
    scriptName: string;
    rows: string[][];
    stub?: string;
    eventName?: string;
    baseSha?: string;
    diffBase?: string;
    changedFiles?: number;
    sameRepo?: boolean;
    queued?: string;
    reused?: string;
  }) {
    const root = dirname(repo);
    const runnerTemp = join(root, "runner-temp");
    const trusted = join(runnerTemp, "trusted-scope");
    mkdirSync(trusted, { recursive: true });
    writeFileSync(
      join(trusted, opts.scriptName),
      opts.stub ?? readFileSync(resolve(`ci/${opts.scriptName}`)),
    );
    writeFileSync(
      join(trusted, "e2e-test-helpers.mjs"),
      readFileSync(resolve("ci/e2e-test-helpers.mjs")),
    );
    writeFileSync(
      join(runnerTemp, "pr-files.tsv"),
      opts.rows.map((row) => `${row.join("\t")}\n`).join(""),
    );
    const diffBase = join(runnerTemp, "pr-diff-base");
    if (opts.diffBase === undefined) rmSync(diffBase, { force: true });
    else writeFileSync(diffBase, `${opts.diffBase}\n`);
    const output = join(root, "github-output.txt");
    writeFileSync(output, "");
    // No GH_TOKEN on purpose: classification must work token-free.
    const env = {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      GIT_CEILING_DIRECTORIES: root,
      EVENT_NAME: opts.eventName ?? "pull_request",
      BASE_SHA: opts.baseSha ?? "",
      CHANGED_FILES: String(opts.changedFiles ?? opts.rows.length),
      SAME_REPO: String(opts.sameRepo ?? true),
      DRAFT: "false",
      QUEUED: opts.queued ?? "false",
      REUSED: opts.reused ?? "false",
      RUNNER_TEMP: runnerTemp,
      GITHUB_OUTPUT: output,
    };
    const result = spawnSync("bash", ["-c", classifyScript(opts.file)], {
      cwd: repo,
      env,
      encoding: "utf8",
    });
    return { status: result.status, stderr: result.stderr, outputs: readFileSync(output, "utf8") };
  }

  const wellFormedAllSkipping = [
    "#!/usr/bin/env bash",
    "printf 'docs_only=true\\nskip_e2e=true\\napp=false\\nworker=false\\ndb=false\\nfull=false\\ndraft=false\\n'",
    "",
  ].join("\n");

  it("publishes the real verdicts for a docs-only PR, token-free", () => {
    const result = runClassify({
      file: "ci.yml",
      scriptName: "change-scope.sh",
      rows: [
        ["docs/guide.md", ""],
        ["README.md", ""],
      ],
    });
    expect(result.status, result.stderr).toBe(0);
    const lines = result.outputs.trim().split("\n");
    expect(lines).toHaveLength(11);
    for (const line of lines) expect(line).toMatch(/^[a-z0-9_]+=(true|false)$/);
    expect(lines).toContain("docs_only=true");
    expect(lines).toContain("skip_ui_audits=false");
  });

  it("publishes run-everything verdicts for a code PR", () => {
    const result = runClassify({
      file: "ci.yml",
      scriptName: "change-scope.sh",
      rows: [["src/app.ts", ""]],
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.outputs).toContain("docs_only=false");
    expect(result.outputs).toContain("app=true");
  });

  it("only exempts exact, same-repo edits to standalone release-tool selftests", () => {
    const path = "ci/kit-cutover-evidence.test.mjs";
    git("config", "user.name", "Scope Fixture");
    git("config", "user.email", "scope@example.test");
    writeFileSync(join(repo, path), "// base\n");
    git("add", path);
    git("commit", "-qm", "base");
    git("tag", "scope-base");
    writeFileSync(join(repo, path), "// changed test\n");
    git("commit", "-qam", "edit test");
    const options = { file: "ci.yml", scriptName: "change-scope.sh", baseSha: "scope-base" };
    const eligible = [[path, ""]];
    const allowed = runClassify({ ...options, rows: eligible });
    expect(allowed.status, allowed.stderr).toBe(0);
    expect(allowed.outputs).toContain("skip_ui_audits=true");
    expect(allowed.outputs).toContain("full=true");
    expect(allowed.outputs).toContain("isolated=false");

    for (const other of [
      "src/app.ts",
      "web/src/routes/+page.svelte",
      "public/styles.css",
      "test/helpers/fixture.ts",
      "ci/kit-cutover-deploy.mjs",
      "drizzle/0000.sql",
      "package-lock.json",
      ".github/workflows/ci.yml",
      "test/unknown.test.ts",
    ]) {
      const mixed = runClassify({ ...options, rows: [...eligible, [other, ""]] });
      expect(mixed.status, mixed.stderr).toBe(0);
      expect(mixed.outputs).toContain("skip_ui_audits=false");
    }
    for (const result of [
      runClassify({ ...options, rows: [[path, "src/app.ts"]] }),
      runClassify({ ...options, rows: eligible, changedFiles: 2 }),
      runClassify({ ...options, rows: [...eligible, ...eligible] }),
      runClassify({ ...options, rows: eligible, sameRepo: false }),
      runClassify({ ...options, rows: eligible, baseSha: "missing-base" }),
      runClassify({ ...options, rows: eligible, stub: wellFormedAllSkipping }),
    ]) {
      expect(result.status, result.stderr).toBe(0);
      expect(result.outputs).toContain("skip_ui_audits=false");
    }
    // A moved base: the event base is not in the clone, but the merge's own
    // first parent is, so the audits stay skippable against it.
    const mergeBase = spawnSync("git", ["rev-parse", "scope-base"], {
      cwd: repo,
      encoding: "utf8",
    }).stdout.trim();
    const moved = { ...options, rows: eligible, baseSha: "missing-base" };
    const kept = runClassify({ ...moved, diffBase: mergeBase });
    expect(kept.status, kept.stderr).toBe(0);
    expect(kept.outputs).toContain("skip_ui_audits=true");
    for (const diffBase of ["scope-base", "0".repeat(40)]) {
      const result = runClassify({ ...moved, diffBase });
      expect(result.status, result.stderr).toBe(0);
      expect(result.outputs).toContain("skip_ui_audits=false");
    }

    git("rm", path);
    git("commit", "-qm", "delete test");
    const deleted = runClassify({ ...options, rows: eligible });
    expect(deleted.status, deleted.stderr).toBe(0);
    expect(deleted.outputs).toContain("skip_ui_audits=false");
  });

  it("fails closed and publishes nothing on extra or malformed verdict lines", () => {
    for (const stub of [
      `${wellFormedAllSkipping}printf 'extra=true\\n'\n`,
      `${wellFormedAllSkipping}printf 'skip_ui_audits=maybe\\n'\n`,
      "#!/usr/bin/env bash\nprintf 'docs_only=maybe\\nskip_e2e=true\\napp=false\\nworker=false\\ndb=false\\nfull=false\\ndraft=false\\n'\n",
      "#!/usr/bin/env bash\nprintf 'docs_only=true\\ndocs_only=false\\n'\n",
    ]) {
      const result = runClassify({
        file: "ci.yml",
        scriptName: "change-scope.sh",
        rows: [["docs/guide.md", ""]],
        stub,
      });
      expect(result.status).not.toBe(0);
      expect(result.outputs).toBe("");
    }
  });

  it("downgrades a well-formed fast-pass claim that the file list contradicts", () => {
    const result = runClassify({
      file: "ci.yml",
      scriptName: "change-scope.sh",
      rows: [
        ["src/app.ts", ""],
        [".github/workflows/ci.yml", ""],
      ],
      stub: wellFormedAllSkipping,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.outputs).toContain("docs_only=false");
    expect(result.outputs).toContain("full=true");
  });

  it("downgrades a skip_e2e claim for a browser-observable path", () => {
    const result = runClassify({
      file: "e2e.yml",
      scriptName: "change-scope.sh",
      rows: [["src/app.ts", ""]],
      stub: wellFormedAllSkipping,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.outputs).toContain("skip_e2e=false");
    expect(result.outputs).toContain("docs_only=false");
  });

  it("publishes path-scope verdicts only when they are a single boolean line", () => {
    const ok = runClassify({
      file: "backup-bootstrap-selftest.yml",
      scriptName: "path-scope.sh",
      rows: [["docs/guide.md", ""]],
    });
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.outputs).toBe("relevant=false\n");

    const bad = runClassify({
      file: "backup-bootstrap-selftest.yml",
      scriptName: "path-scope.sh",
      rows: [["docs/guide.md", ""]],
      stub: "#!/usr/bin/env bash\nprintf 'relevant=maybe\\n'\n",
    });
    expect(bad.status).not.toBe(0);
    expect(bad.outputs).toBe("");
  });

  it("keeps non-PR events on the constant run-everything verdicts", () => {
    for (const eventName of ["merge_group", "push", "schedule", "workflow_dispatch"]) {
      const result = runClassify({
        file: "ci.yml",
        scriptName: "change-scope.sh",
        rows: [],
        eventName,
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.outputs).toContain("docs_only=false");
      expect(result.outputs).toContain("full=true");
      expect(result.outputs).toContain("skip_ui_audits=false");
      expect(result.outputs).toContain("draft=false\nisolated=false\nqueued=false\nreused=false\n");
    }
  });

  it("maps queue mode onto the draft fast pass and refuses mixed verdicts", () => {
    const base = { file: "ci.yml", scriptName: "change-scope.sh", rows: [["src/app.ts", ""]] };
    const reused = runClassify({ ...base, rows: [], eventName: "push", reused: "true" });
    expect(reused.outputs).toMatch(/draft=true\n[\s\S]*queued=false\nreused=true\n/);
    expect(runClassify({ ...base, queued: "true" }).outputs).toMatch(
      /draft=false\n[\s\S]*queued=true\nreused=false\n/,
    );
    expect(runClassify({ ...base, queued: "true", reused: "true" }).status).not.toBe(0);
    expect(classifyStep("ci.yml")).toContain(
      "REUSED: ${{ github.event_name == 'push' && needs.queue-mode.result == 'success' && needs.queue-mode.outputs.reused == 'true' }}",
    );
  });
});
