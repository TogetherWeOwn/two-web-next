// Independent content contract: identically incomplete renderers must not pass
// parity. Exercise real HTML/Markdown output, with no DB, sessions or network.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { URL, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { faqPageData } from "../src/faq-content";
import type { Env } from "../src/env";
import app from "./app";
import {
  guidanceFor,
  htmlLinks,
  htmlText,
  markdownLinks,
  publicGuidePath,
  readRepo,
  recoveryGuide,
  repoRoot,
} from "./helpers/rsvp-recovery-guide";

const origin = "https://example.test";
const env = { APP_URL: origin } as Env;
const scratch = mkdtempSync(
  join(
    process.env.PAPERCLIP_RUN_SCRATCH_DIR ?? process.env.PAPERCLIP_SCRATCH_DIR ?? tmpdir(),
    "faq-recovery-",
  ),
);
const webRequire = createRequire(new URL("../web/package.json", import.meta.url));
const { compile } = webRequire("svelte/compiler") as {
  compile(
    source: string,
    options: { generate: string; dev: boolean; filename: string },
  ): { js: { code: string } };
};
let outputs: Record<"Hono" | "Kit" | "Markdown", string>;

beforeAll(async () => {
  // Adapted from kit-faq-parity.test.ts: compile the actual page and its actual
  // children, not a stand-in that merely repeats faqPageData.
  const entry = join(scratch, "entry.mjs");
  const outfile = join(scratch, "faq.mjs");
  writeFileSync(
    entry,
    `
import { render } from "svelte/server";
import Page from ${JSON.stringify(join(repoRoot, "web/src/routes/faq/+page.svelte"))};
import { LEAF_CRITICAL_CSS } from ${JSON.stringify(join(repoRoot, "src/leaf-critical-css.ts"))};
export const renderPage = data => { const r = render(Page, { props: { data: { ...data, leafCss: LEAF_CRITICAL_CSS } } }); return r.head + r.body; };
`,
  );
  await build({
    entryPoints: [entry],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile,
    absWorkingDir: repoRoot,
    nodePaths: [join(repoRoot, "web/node_modules"), join(repoRoot, "node_modules")],
    alias: { "#lib": join(repoRoot, "web/src/lib") },
    plugins: [
      {
        name: "real-faq-ssr",
        setup(plugin) {
          plugin.onLoad({ filter: /\.svelte$/ }, ({ path }) => ({
            contents: compile(readFileSync(path, "utf8"), {
              generate: "server",
              dev: false,
              filename: path,
            }).js.code,
            loader: "js",
            resolveDir: dirname(path),
          }));
        },
      },
    ],
  });
  const { renderPage } = (await import(pathToFileURL(outfile).href)) as {
    renderPage(data: ReturnType<typeof faqPageData>): string;
  };
  const hono = await app.request("/faq", {}, env);
  const markdown = await app.request("/faq.md", {}, env);
  expect(hono.status).toBe(200);
  expect(markdown.status).toBe(200);
  expect(hono.headers.getSetCookie()).toEqual([]);
  expect(markdown.headers.getSetCookie()).toEqual([]);
  outputs = {
    Hono: await hono.text(),
    Kit: renderPage(faqPageData(origin)),
    Markdown: await markdown.text(),
  };
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function eventsText(renderer: keyof typeof outputs) {
  if (renderer === "Markdown") {
    const match = /## Events\s+([\s\S]*?)(?=\n## |$)/.exec(outputs.Markdown);
    expect(match, "Markdown retains the existing Events group").not.toBeNull();
    return match![1]!.replace(/\s+/g, " ");
  }
  const match = /<section\b[^>]*aria-labelledby="faq-events"[^>]*>([\s\S]*?)<\/section>/.exec(
    outputs[renderer],
  );
  expect(match, `${renderer} retains the existing Events group`).not.toBeNull();
  return htmlText(match![1]!);
}

const meanings = [
  [
    "Going expresses plans without measuring attendance",
    /I'm in to mark yourself Going/,
    /Going expresses your plan to show up/,
    /not measured attendance/,
  ],
  [
    "launch events are uncapped and there are three Discord RSVP answers",
    /\/rsvp as Going, Interested, or Declined/,
    /Event seat caps and waitlists are not active at launch/,
  ],
  [
    "Discord reminders are best-effort with a count-only fallback",
    /Going or Interested \(not Declined\)/,
    /at most one best-effort reminder/,
    /final 15 minutes/,
    /count-only summary/,
  ],
  [
    "reminders stay in the event channel with pings suppressed",
    /event's Discord channel/,
    /channel-only \(never DMs\)/,
    /notification pings suppressed/,
  ],
  ["members can withdraw a website answer", /Can't make it/, /to withdraw/],
  [
    "saved means the website answer is saved and only the event listing mirrors",
    /Saved|saved/i,
    /sync|mirror/i,
    /(?:not|isn't|does not|doesn't)[^.]{0,100}fail/i,
    /event listing mirror to Discord is pending/,
    /individual RSVP answer is not sent to Discord/,
  ],
  [
    "unknown results require checking before another write",
    /couldn't confirm|unknown|uncertain/i,
    /refresh|reload/i,
    /before[^.]{0,100}(?:again|another|writ|resubmi)/i,
  ],
] as const;

for (const renderer of ["Hono", "Kit", "Markdown"] as const) {
  describe(`${renderer} public Events FAQ recovery acceptance`, () => {
    it("positive control: retains public event discovery and sign-in advice", () => {
      const text = eventsText(renderer);
      expect(text).toMatch(/Events page/i);
      expect(text).toMatch(/Discord/i);
      expect(text).toMatch(/log.?in|sign.?in/i);
      expect(text).not.toMatch(/join the waitlist|FIFO|waitlist promotions/i);
    });
    for (const [name, ...requirements] of meanings) {
      it(name, () => {
        const text = eventsText(renderer);
        for (const pattern of requirements) expect(text, name).toMatch(pattern);
      });
    }
  });
}

describe("recovery contract positive and negative controls", () => {
  it("matches a heading decision without borrowing another branch's advice", () => {
    const sample =
      "## Saved\nSaved. Syncing to Discord. Your answer is saved.\n## Unknown\nWe couldn't confirm your RSVP. Refresh before another write.";
    const saved = guidanceFor(sample, /Saved\. Syncing to Discord\./);
    expect(saved).toContain("Your answer is saved");
    expect(saved).not.toContain("Refresh");
    expect(guidanceFor(sample, /couldn't confirm/)).toContain("Refresh before another write");
    expect(() => guidanceFor(sample, /Your session expired/)).toThrow(/recovery branch/);
  });

  it("matches a table decision without mixing outcomes", () => {
    const sample =
      "## Decisions\n| Notice | Next step |\n| Saved. Syncing to Discord. | Do not save again. |\n| Your session expired. | Sign in, then check the event. |";
    const saved = guidanceFor(sample, /Saved\. Syncing to Discord\./);
    expect(saved).toContain("Do not save again");
    expect(saved).not.toContain("Sign in");
  });

  it("recognizes an inspectable public guide link and rejects dead or foreign targets", () => {
    const href = "https://github.com/TogetherWeOwn/two-web-next/blob/main/docs/example-rsvp.md";
    expect(publicGuidePath(htmlLinks(`<a href="${href}">RSVP recovery</a>`)[0]!)).toBe(
      "docs/example-rsvp.md",
    );
    expect(publicGuidePath(markdownLinks(`[RSVP recovery](${href})`)[0]!)).toBe(
      "docs/example-rsvp.md",
    );
    expect(publicGuidePath("/docs/example-rsvp.md")).toBeNull();
    expect(publicGuidePath("https://example.test/docs/example-rsvp.md")).toBeNull();
  });
});
