// Kit member-board SSR render contract: the real
// web/src/routes/leaderboards/members/+page.svelte, compiled with the web
// workspace's svelte/compiler and bundled by esbuild (the same harness as
// test/kit-about-parity.test.ts), rendered with fake load data. The board is
// members-only, so its chrome must be the member chrome Hono serves from
// src/page-shell.tsx (Signed in + viewer name + Sign out form), never the
// Shell default guest chrome. The executed parity journey caught the guest
// default in CI; this render pins it hermetically.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { URL, fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseActivityParam } from "../src/leaderboards/members";
import {
  frozenSeasonFixture,
  prepareSeasonBoardFixtures,
  renderMemberBoard,
} from "./fixtures/member-board-viewer";

const root = fileURLToPath(new URL("../", import.meta.url));
const webRequire = createRequire(new URL("../web/package.json", import.meta.url));
const { compile } = webRequire("svelte/compiler") as {
  compile: (
    source: string,
    options: { generate: string; dev: boolean; filename: string },
  ) => { js: { code: string } };
};

type BoardData = Record<string, unknown>;
let renderPage: (data: BoardData) => string;
let scratch = "";

function baseData(overrides: BoardData = {}): BoardData {
  return {
    season: "all",
    scope: "overall",
    activity: null,
    rows: [{ username: "Vic", count: 3, rank: 1, isViewer: true }],
    viewerUsername: "Vic",
    available: true,
    appUrl: "https://example.test",
    ...overrides,
  };
}

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), "kit-members-render-"));
  const entry = join(scratch, "kit-members-render-entry.mjs");
  writeFileSync(
    entry,
    `
import { render } from "svelte/server";
import Page from ${JSON.stringify(join(root, "web/src/routes/leaderboards/members/+page.svelte"))};
export function renderPage(data) {
  const { head, body } = render(Page, { props: { data } });
  return "<head>" + head + "</head><body>" + body + "</body>";
}
`,
  );
  const outfile = join(scratch, "kit-members-render.mjs");
  await build({
    entryPoints: [entry],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile,
    logLevel: "warning",
    absWorkingDir: root,
    nodePaths: [join(root, "web/node_modules"), join(root, "node_modules")],
    alias: { "#lib": join(root, "web/src/lib/") },
    plugins: [
      {
        name: "kit-members-svelte-ssr",
        setup(plugin) {
          plugin.onLoad({ filter: /\.svelte$/ }, (args) => {
            const source = readFileSync(args.path, "utf8");
            const { js } = compile(source, {
              generate: "server",
              dev: false,
              filename: args.path,
            });
            return { contents: js.code, loader: "js", resolveDir: dirname(args.path) };
          });
        },
      },
    ],
  });
  ({ renderPage } = (await import(pathToFileURL(outfile).href)) as {
    renderPage: (data: BoardData) => string;
  });
});

describe("Isolated Kit season board render", () => {
  beforeAll(prepareSeasonBoardFixtures);

  it("describes Going sign-ups, keeps tied positions and offers a privacy opt-out link", () => {
    const html = renderMemberBoard("season", "overall", true, false, {
      rows: [
        { username: "Vic", count: 3, rank: 1, isViewer: true },
        { username: "Mira", count: 3, rank: 2, isViewer: false },
      ],
    });
    expect(html).toContain('<td>1</td><th scope="row">Vic (you)</th><td>3 · Tied</td>');
    expect(html).toContain('<td>2</td><th scope="row">Mira</th><td>3 · Tied</td>');
    expect(html).toContain("current Going sign-ups for published or past events");
    expect(html).toContain(
      'opt out of leaderboards in your <a href="/profile">profile settings</a>',
    );
  });

  it("round-trips an accepted game spelling whose lowercase exceeds the limit", () => {
    const activityInput = `${"A".repeat(99)}İ`;
    const activity = activityInput.toLowerCase();
    expect(parseActivityParam(activity)).toMatchObject({ ok: false });
    const html = renderMemberBoard("season", "relative", true, false, { activity, activityInput });
    const links = [...html.matchAll(/href="(\/leaderboards\/members\?[^" ]+)"/g)];
    const games = links
      .map(
        ([, href]) => new URL(href!.replaceAll("&amp;", "&"), "https://example.test").searchParams,
      )
      .filter((params) => params.has("activity"));
    expect(games).toHaveLength(6);
    for (const game of games) {
      expect(parseActivityParam(game.get("activity"))).toEqual({ ok: true, game: activity });
    }
    expect(html).toContain(`name="activity" type="text" value="${activityInput}"`);
  });

  it("labels synthetic ranks as frozen attendance and omits sign-up controls", () => {
    const html = renderMemberBoard("season", "overall", true, false, frozenSeasonFixture("ranked"));
    expect(html).toContain("Members ranked by events with a frozen attendance record.");
    expect(html).toContain("met the event’s voice attendance threshold");
    expect(html).toContain("<caption>Recorded events, season 2000-02</caption>");
    expect(html).toContain('<th scope="col">Recorded events</th>');
    expect(html).toContain("8 recorded events");
    expect(html).toContain("1 recorded event<");
    expect(html).toContain('<td>2</td><th scope="row">Fixture viewer (you)</th><td>1</td>');
    expect(html).not.toMatch(/Going counts|sign-ups|Played|Filter the leaderboard|Board scope/);
    expect(html).not.toMatch(/42 recorded events|12 recorded events|fixture-echo-event/);
  });

  it.each([
    ["opted-out", "You are opted out of leaderboards."],
    ["zero", "You have 0 recorded events this season."],
  ] as const)("withholds stale ranking positions for a %s viewer", (state, message) => {
    const fixture = frozenSeasonFixture(state);
    const html = renderMemberBoard("season", "overall", true, false, {
      ...fixture,
      result: {
        status: "ready",
        viewer: state,
        rows: [
          { username: "Private fixture marker", rank: 1, count: 9, isViewer: true },
          { username: "Fixture neighbor", rank: 2, count: 8, isViewer: false },
        ],
      },
    } satisfies typeof fixture);
    expect(html).toContain(message);
    expect(html).not.toMatch(
      /Private fixture marker|Fixture neighbor|<table|temporarily unavailable/,
    );
  });

  it.each([
    ["opted-out", "You are opted out of leaderboards.", true],
    ["zero", "You have 0 recorded events this season.", false],
    ["unavailable", "Attendance standings are temporarily unavailable.", false],
  ] as const)("renders a distinct %s frozen result", (state, message, hasRows) => {
    const html = renderMemberBoard("season", "overall", true, false, frozenSeasonFixture(state));
    expect([...html.matchAll(/role="status">([^<]+)<\/p>/g)].map((match) => match[1])).toEqual([
      message,
    ]);
    expect(html.includes("<table")).toBe(hasRows);
    expect(html).not.toContain("Fixture viewer (you)");
    expect(html).not.toContain("Answer going");
  });
});

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

describe("Kit member board render", () => {
  it("renders Rooms Sparked counts with their own navigation and empty and unavailable states", () => {
    const html = renderPage(baseData({ sparks: true }));
    expect(html).toContain("<h1>Rooms Sparked</h1>");
    expect(html).toContain('href="/leaderboards/members?board=sparks" aria-current="page"');
    expect(html).toContain('<th scope="col">Rooms Sparked</th>');
    expect(html).toContain('<td>1</td><th scope="row">Vic (you)</th><td>3</td>');
    expect(html).not.toMatch(/Board scope|Filter the leaderboard|href="\/members\//);
    expect(renderPage(baseData({ sparks: true, rows: [] }))).toContain(
      "Nobody is ranked for Rooms Sparked yet.",
    );
    expect(renderPage(baseData({ sparks: true, available: false, rows: [] }))).toContain(
      "Rankings are temporarily unavailable.",
    );
  });

  it.each([false, true])("labels only the current member (Rooms Sparked: %s)", (sparks) => {
    const html = renderPage(
      baseData({
        sparks,
        rows: [
          { username: "Vic", count: 8, rank: 1, isViewer: false },
          { username: "Vic", count: 3, rank: 2, isViewer: true },
        ],
      }),
    );
    expect(html).toContain('<tr><td>1</td><th scope="row">Vic</th><td>8</td></tr>');
    expect(html).toContain(
      '<tr aria-current="true"><td>2</td><th scope="row">Vic (you)</th><td>3</td></tr>',
    );
    expect(html.match(/Vic \(you\)/g)).toHaveLength(1);
  });

  it("serves member chrome (Signed in, viewer name, Sign out), never guest chrome", () => {
    const html = renderPage(baseData());
    expect(html).toContain('<form method="post" action="/logout">');
    expect(html).toContain('<span class="account-caption">Signed in</span>');
    expect(html).toContain('<span class="who">Vic</span>');
    expect(html).toContain("Sign out");
    expect(html).not.toContain("Welcome, guest");
    expect(html).not.toContain("Sign in with Discord");
    // The viewer's own row is marked from the server-side isViewer flag.
    expect(html).toContain('aria-current="true"');
  });

  it("links the board in the Primary nav as the current page, as Hono does, not Events", () => {
    const nav = renderPage(baseData()).match(
      /<nav[^>]*aria-label="Primary"[^>]*>([\s\S]*?)<\/nav>/,
    );
    expect(nav).not.toBeNull();
    expect(nav![1]).toContain(
      '<a href="/leaderboards/members" aria-current="page">Leaderboard</a>',
    );
    // Events is a sibling section here, never the current page.
    expect(nav![1]).toContain('<a href="/events">Events</a>');
  });
});
