import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import biome from "../biome.json";
import { rejected, rejectedIn } from "./helpers/lint-rule";

/** The files that biome.json names one by one for a rule: those it runs on, or those it exempts. */
const named = (rule: string, prefix: "" | "!") =>
  biome.overrides
    .filter(({ plugins }) => plugins?.includes(`./ci/biome/${rule}.grit`))
    .flatMap(({ includes }) => includes)
    .filter((path) => path.startsWith("!") === (prefix === "!") && !path.includes("*"))
    .map((path) => path.slice(prefix.length).replaceAll("\\", ""));
const ownExpression = named("only-named-response-reads", "");
const wholeBody = named("no-unbounded-response-read", "!").filter(
  (path) => !ownExpression.includes(path),
);
const ownReader = named("no-own-response-reader", "!");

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
    "await new Response(bytes).json();",
    "new Response(bytes.subarray(0)).json();",
    "new Response(bytes.subarray()).text();",
    "await new Response(bytes.subarray(0, size)).json();",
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
      "JSON.parse(new TextDecoder().decode(bytes.subarray(0, size)));",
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

it("exempts a file by its whole path, not by how the path ends", () => {
  const read = ["await (await fetch(url)).json();"];
  const reader = ["res.body.getReader();"];
  const rendered = [
    "await c.res.clone().text();",
    "await cleanResponse.clone().text();",
    "await pastResponse.clone().text();",
    "await response.clone().text();",
    "await new Response(bytes, init).formData();",
    "await res.text();",
    "await response.text();",
  ];
  const files = (paths: string[], lines: string[]) =>
    Object.fromEntries(paths.map((path) => [path, lines]));
  // The same path one level deeper, such as web/src/discord.ts for src/discord.ts.
  const nested = (paths: string[]) => [
    ...paths.flatMap((path) => [`src/${path}`, `ci/${path}`, `web/src/${path}`]),
    ...paths.filter((path) => path.startsWith("src/")).map((path) => `web/${path}`),
    ...paths.filter((path) => path.startsWith("web/src/")).map((path) => path.slice(4)),
  ];

  expect(nested(wholeBody)).toContain("web/src/discord.ts");
  for (const [paths, lines] of [
    [wholeBody, read],
    [ownReader, reader],
    [ownExpression, rendered],
  ] as const) {
    expect(paths.filter((path) => !existsSync(resolve(import.meta.dirname, "..", path)))).toEqual(
      [],
    );
    const elsewhere = files([...nested(paths), "src/new.ts", "web/src/new.ts"], [...lines]);
    expect(rejected(elsewhere)).toEqual(elsewhere);
  }

  // The listed files keep only their own kind of exemption.
  expect(rejected(files(wholeBody, read))).toEqual({});
  expect(rejected(files(ownReader, reader))).toEqual({});
  const allowed = Object.entries(rejected(files(ownExpression, [...rendered, ...read]))).map(
    ([path, lines]) => [path, rendered.filter((line) => !lines.includes(line))],
  );
  expect(Object.fromEntries(allowed)).toEqual({
    "ci/check-worker-startup.mjs": ["await new Response(bytes, init).formData();"],
    "src/auth-status.ts": ["await c.res.clone().text();"],
    "src/bot/client-transport.ts": ["await res.text();"],
    "src/bot/event-read.ts": ["await response.text();"],
    "src/events/routes-calendar.tsx": [
      "await pastResponse.clone().text();",
      "await response.clone().text();",
    ],
    "src/freeze-banner.ts": ["await response.clone().text();"],
    "src/kit-events.ts": ["await cleanResponse.clone().text();"],
    "src/kit-past-events.ts": ["await cleanResponse.clone().text();"],
    "src/kit-worker-response.ts": ["await response.clone().text();"],
    "src/route-ownership.ts": ["await response.clone().text();"],
    "src/webmcp-pilot.ts": ["await c.res.clone().text();"],
    "src/write-recovery.tsx": ["await response.clone().text();"],
  });
});
