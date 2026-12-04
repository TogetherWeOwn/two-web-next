import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { expect, it } from "vitest";

const origin = "https://next.togetherweown.com";
const sitemap = `${origin}/sitemap_index.xml?catalog=`;
const game = (slug: string) => `${origin}/games/${slug}`;

type Reply = { status: number; type: string; body: string; bytes?: number };

function xml(body: string): Reply {
  return { status: 200, type: "application/xml; charset=UTF-8", body };
}

function index(...urls: string[]) {
  return xmlSet("sitemapindex", "sitemap", urls);
}

function child(...urls: string[]) {
  return xmlSet("urlset", "url", urls);
}

function xmlSet(root: string, entry: string, urls: string[]) {
  const rows = urls.map((url) => `<${entry}><loc>${url}</loc></${entry}>`).join("");
  return xml(`<${root} xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${rows}</${root}>`);
}

function page(url: string): Reply {
  return {
    status: 200,
    type: "text/html; charset=UTF-8",
    body: `<html><head><template><link rel="canonical" href="/ignored"></template>
      <link HREF='${url}' rel='alternate CANONICAL'></head>
      <body><link rel="canonical" href="/ignored"></body></html>`,
  };
}

function run(responses: Record<string, Reply>) {
  const dir = mkdtempSync(join(tmpdir(), "catalog-sitemap-check-"));
  try {
    writeFileSync(join(dir, "replies.json"), JSON.stringify(responses));
    writeFileSync(join(dir, "requests"), "");
    writeFileSync(
      join(dir, "curl"),
      `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const url = args.at(-1);
fs.appendFileSync(path.join(__dirname, 'requests'), url + '\\n');
if (args[0] !== '--disable' || args.includes('--location')) process.exit(2);
const replies = JSON.parse(fs.readFileSync(path.join(__dirname, 'replies.json'), 'utf8'));
const reply = replies[url];
if (!reply) process.exit(6);
process.stdout.write(reply.bytes ? 'x'.repeat(reply.bytes) : reply.body);
process.stdout.write(args[args.indexOf('--write-out') + 1]
  .replace('%{content_type}', reply.type).replace('%{http_code}', reply.status));
`,
      { mode: 0o700 },
    );
    const result = spawnSync("python3", ["bin/catalog-sitemap-check.py", "--target", "staging"], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH ?? ""}` },
      timeout: 10_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.stderr).toBe("");
    return {
      exit: result.status,
      report: JSON.parse(result.stdout),
      requests: readFileSync(join(dir, "requests"), "utf8").trim().split("\n"),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

it("validates every child reference and samples at most three games on each boundary", () => {
  const sampled = ["a", "c", "e", "f", "h", "j"].map(game);
  const result = run({
    [`${sitemap}index`]: index(`${sitemap}1`, `${sitemap}2`, `${sitemap}3`),
    [`${sitemap}1`]: child(...["a", "b", "c", "d", "e"].map(game)),
    [`${sitemap}3`]: child(...["f", "g", "h", "i", "j"].map(game)),
    ...Object.fromEntries(sampled.map((url) => [url, page(url)])),
  });
  expect(result.exit).toBe(0);
  expect(result.report).toMatchObject({
    children: 3,
    boundaries: [
      { url: `${sitemap}1`, entries: 5 },
      { url: `${sitemap}3`, entries: 5 },
    ],
    samples: sampled.map((url) => ({ url, status: 200, self_canonical: true })),
    issue_count: 0,
  });
  expect(result.requests).toHaveLength(9);
  expect(result.requests).not.toContain(`${sitemap}2`);
});

it("rejects unsafe and non-sequential children before requesting any of them", () => {
  const result = run({
    [`${sitemap}index`]: index(`${sitemap}1`, "https://example.com/", `${sitemap}1`),
  });
  expect(result.exit).toBe(1);
  expect(result.report.children).toBe(3);
  expect(result.report.issues).toEqual([
    { where: `${sitemap}index`, reason: `entry 2: expected ${sitemap}2` },
    { where: `${sitemap}index`, reason: `entry 3: expected ${sitemap}3` },
  ]);
  expect(result.requests).toEqual([`${sitemap}index`]);
});

it("reports duplicate and off-origin entries and sampled status and canonical mismatches", () => {
  const result = run({
    [`${sitemap}index`]: index(`${sitemap}1`, `${sitemap}2`),
    [`${sitemap}1`]: child(game("a"), game("b"), game("b")),
    [`${sitemap}2`]: child(game("b"), "https://example.com/games/z", game("c")),
    [game("a")]: { status: 302, type: "text/html", body: "" },
    [game("b")]: page(game("other")),
    [game("c")]: page("/relative"),
  });
  expect(result.exit).toBe(1);
  expect(result.report.issues.map(({ reason }: { reason: string }) => reason)).toEqual([
    "HTTP 302, expected 200",
    `canonical mismatch (${game("other")})`,
    `entry 3: duplicate game URL ${game("b")}`,
    `entry 1: duplicate game URL ${game("b")}`,
    "entry 2: invalid or off-origin game URL",
    "canonical mismatch (invalid or off-origin URL)",
  ]);
  expect(result.requests).toHaveLength(6);
});

it("checks a one-page catalog once and caps the displayed findings", () => {
  const result = run({
    [`${sitemap}index`]: index(`${sitemap}1`),
    [`${sitemap}1`]: child(...Array<string>(24).fill("https://example.com/games/z")),
  });
  expect(result.exit).toBe(1);
  expect(result.report.issue_count).toBe(24);
  expect(result.report.issues).toHaveLength(20);
  expect(result.requests).toEqual([`${sitemap}index`, `${sitemap}1`]);
});

it.each([
  [
    xml('<!DOCTYPE sitemapindex SYSTEM "https://example.com/a.dtd"><sitemapindex/>'),
    "XML document type is forbidden",
  ],
  [xml("<sitemapindex>"), "malformed sitemap XML"],
  [{ ...xml(""), bytes: 8 * 1024 * 1024 + 4097 }, "response exceeds byte limit"],
])("fails closed on unusable index responses", (response, reason) => {
  const result = run({ [`${sitemap}index`]: response });
  expect(result.exit).toBe(1);
  expect(result.report.issues).toEqual([{ where: `${sitemap}index`, reason }]);
  expect(result.requests).toEqual([`${sitemap}index`]);
});
