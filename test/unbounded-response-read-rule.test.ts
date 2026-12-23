import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expect, it } from "vitest";

const root = resolve(import.meta.dirname, "..");

type Diagnostic = {
  category?: string;
  location: { path: string; start: { line: number } };
};

/** Lints the files with the repository's Biome config and returns the lines the rule rejects. */
function rejected(files: Record<string, string[]>) {
  const cwd = mkdtempSync(join(tmpdir(), "response-read-rule-"));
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
    for (const { category, location } of diagnostics) {
      if (category !== "plugin") continue;
      (found[location.path] ??= []).push(files[location.path]![location.start.line - 1]!);
    }
    return found;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

const rejectedIn = (path: string, lines: string[]) => rejected({ [path]: lines })[path] ?? [];

it("rejects reads with no limit in a new file, cloned or not", () => {
  const reads = [
    "await res.json();",
    "await res.json<Reply>();",
    "await res.formData();",
    "await res.clone().json();",
    "await res.clone().json<Reply>();",
    "await res?.clone().text();",
    "await res.clone().arrayBuffer();",
    "await new Response(res.body).json();",
    "await (await fetch(request)).clone().text();",
    "await fetch(request).then((reply) => reply.clone().json());",
    "res.clone().body!.getReader();",
    'res.clone().body?.getReader({ mode: "byob" });',
    "const copy = res.clone(); await copy.json();",
  ];
  expect(rejectedIn("src/games/new-client.ts", reads)).toEqual(reads);
});

it("rejects each read that a past fix gave a limit, in the file it was in", () => {
  const past = {
    "bin/revision-check.mjs": ["const data = await response.json(); // #2976"],
    "bin/version-check.mjs": ["const data = await response.json(); // #2968"],
    "ci/check-production-triggers.mjs": ["const text = await response.text(); // #2990"],
    "ci/kit-cutover-evidence.mjs": ["const body = await response.json(); // #2933"],
    "ci/kit-cutover-staging.mjs": ["const body = await response.json(); // #3008"],
    "ci/post-deploy-watch.mjs": ["body = await response.json(); // #2961"],
    "ci/production-deploy-gate.mjs": [
      "const data = await response.json(); // #2959",
      "sumScriptErrors(await response.json()); // #2947",
      "assertProductionProtection(await response.json(), { autoApprove }); // #2951",
      "const journal = await response.json(); // #2953",
      "const bytes = Buffer.from(await zip.arrayBuffer()); // #2955",
      "const comparison = await response.json(); // #2956",
      "const items = (await response.json())?.result?.items; // #2958",
      "ledger = await response.json(); // #2960",
    ],
    "ci/rollback-target.mjs": [
      "const body = await response.json(); // #2949",
      "const sql = () => response.text(); // #2972",
    ],
    "ci/staging-deploy-gate.mjs": ["const read = () => response.json(); // #2952"],
    "ci/staging-forward.mjs": ["const compare = await response.json(); // #2940"],
    "ci/staging-provenance.mjs": [
      "const text = await response.text(); // #2938",
      "const { total_count, jobs } = await response.json(); // #2950",
    ],
    "ci/staging-soak-receipt.mjs": [
      "const payload = await response.json(); // #2932",
      "const body = await response.json(); // #2948",
    ],
    "src/bot/client-transport.ts": ["json = await res.json(); // #1125"],
    "src/bot/event-read.ts": ["doc = await response.json(); // #1101"],
  };
  expect(rejected(past)).toEqual(past);
});

it("allows bounded reads, request bodies and clones that nothing reads", () => {
  expect(
    rejectedIn("src/games/new-client.ts", [
      'import { readResponseJson, readResponseText } from "../../lib/response-body.mjs";',
      "await readResponseJson(res, 64 * 1024);",
      "await readResponseText(res.clone(), 64 * 1024);",
      "await new Response(bytes.subarray(0, size)).json();",
      "await request.json();",
      "await request.clone().json();",
      "await request.clone().formData();",
      "request.body?.getReader();",
      "request.clone().body?.getReader();",
      "await c.req.json<Reply>();",
      "await c.req.raw.clone().text();",
      'await cache.put("key", res.clone());',
      "Response.json({ ok: true });",
    ]),
  ).toEqual([]);
});

it("allows a rendered page only by its exact expression in its own file", () => {
  const page = "await response.clone().text();";
  const others = [
    "await response.clone().json();",
    "await response.text();",
    "await upstream.clone().text();",
  ];
  expect(rejectedIn("src/freeze-banner.ts", [page, ...others])).toEqual(others);
  expect(rejectedIn("src/games/new-client.ts", [page])).toEqual([page]);
});
