import { afterAll, describe, expect, it } from "vitest";
import {
  OVERALL_CAP,
  RELATIVE_NEIGHBORS,
  type BoardRow,
  type MemberScope,
} from "../src/leaderboards/members";
import { createKitSsrRenderer } from "./helpers/kit-ssr-render";

const { renderPage, cleanup } = await createKitSsrRenderer(
  "web/src/routes/leaderboards/members/+page.svelte",
);
afterAll(cleanup);

type BoardQuery = { season: string; scope: MemberScope; activity: string | null };
const VIEWER = "Caption viewer";
const VIEWER_ID = "100000000000000202";
function sampleRows(): BoardRow[] {
  return [
    { userId: "100000000000000201", username: "Board alpha", count: 9, rank: 1 },
    { userId: VIEWER_ID, username: VIEWER, count: 7, rank: 2 },
    { userId: "100000000000000203", username: "Board gamma", count: 5, rank: 3 },
  ];
}

function renderBoard(query: BoardQuery, rows: BoardRow[]): string {
  return renderPage({
    season: query.season,
    scope: query.scope,
    activity: query.activity,
    rows: rows.map(({ userId, ...row }) => ({
      ...row,
      isViewer: userId === VIEWER_ID,
    })),
    viewerUsername: VIEWER,
    available: true,
    appUrl: "https://example.test",
  });
}

function captionText(html: string, label: string): string {
  const match = html.match(/<caption[^>]*>([\s\S]*?)<\/caption>/);
  expect(match, `${label} renders a table caption`).not.toBeNull();
  return match![1]!.replace(/\s+/g, " ").trim();
}

function boardRegion(html: string, label: string): string {
  const formEnd = html.lastIndexOf("</form>");
  expect(formEnd, `${label} keeps the filter form`).toBeGreaterThan(-1);
  const mainEnd = html.indexOf("</main>", formEnd);
  expect(mainEnd, `${label} keeps the main landmark`).toBeGreaterThan(-1);
  return html.slice(formEnd + "</form>".length, mainEnd);
}

describe("board captions", () => {
  it("overall caption names the scope, the 1-100 cap and the season/game labels", () => {
    const caption = captionText(
      renderBoard({ season: "2026-09", scope: "overall", activity: "chess" }, sampleRows()),
      `overall`,
    );
    expect(caption).toContain("Overall");
    expect(caption).toMatch(/ranks 1[–-]100/);
    expect(caption).toContain(String(OVERALL_CAP));
    expect(caption).toContain("2026-09");
    expect(caption).toContain("chess");
  });

  it("relative caption names the scope, the neighbor window and the season/game labels", () => {
    const caption = captionText(
      renderBoard({ season: "2026-09", scope: "relative", activity: "chess" }, sampleRows()),
      `relative`,
    );
    expect(caption).toContain("Around you");
    expect(caption).toContain(`${RELATIVE_NEIGHBORS} above and below`);
    expect(caption).toContain("2026-09");
    expect(caption).toContain("chess");
  });

  it("unfiltered captions keep the every-game label", () => {
    for (const scope of ["overall", "relative"] as const) {
      const caption = captionText(
        renderBoard({ season: "all", scope, activity: null }, sampleRows()),
        `${scope} unfiltered`,
      );
      expect(caption).toContain("every game");
    }
  });
});

describe("empty-board recovery", () => {
  it("relative-empty links the overall scope for the same season and game", () => {
    const query: BoardQuery = { season: "2026-09", scope: "relative", activity: "chess" };
    const region = boardRegion(renderBoard(query, []), `relative-empty`);
    expect(region).toContain('href="/leaderboards/members?season=2026-09&amp;activity=chess"');
  });

  it("relative-empty names the ranked path and links events", () => {
    const query: BoardQuery = { season: "9999-09", scope: "relative", activity: "chess" };
    const region = boardRegion(renderBoard(query, []), `relative-empty`);
    expect(region).toContain("going to get ranked");
    expect(region).toMatch(/href="\/events("|\?)/);
  });

  it("overall-empty with a game filter links events and clears the filter", () => {
    const query: BoardQuery = { season: "9999-09", scope: "overall", activity: "chess" };
    const region = boardRegion(renderBoard(query, []), `overall-empty`);
    expect(region).toMatch(/href="\/events("|\?)/);
    expect(region).toContain('href="/leaderboards/members?season=9999-09"');
  });

  it("overall-empty without a filter links events", () => {
    const query: BoardQuery = { season: "all", scope: "overall", activity: null };
    const region = boardRegion(renderBoard(query, []), `overall-empty`);
    expect(region).toMatch(/href="\/events("|\?)/);
    expect(region).not.toContain("show every game");
    expect(region).not.toContain('href="/leaderboards/members"');
  });
});

describe("board caption and empty-state guardrails", () => {
  it("new markup links boards and events only, never profiles or ids", () => {
    const queries: BoardQuery[] = [
      { season: "2026-09", scope: "overall", activity: "chess" },
      { season: "2026-09", scope: "relative", activity: "chess" },
      { season: "all", scope: "overall", activity: null },
      { season: "all", scope: "relative", activity: null },
    ];
    const cases: Array<["table" | "empty", BoardRow[]]> = [
      ["table", sampleRows()],
      ["empty", []],
    ];
    for (const query of queries) {
      for (const [kind, rows] of cases) {
        const region = boardRegion(renderBoard(query, rows), `${query.scope} ${kind}`);
        const hrefs = [...region.matchAll(/href="([^"]*)"/g)].map((m) => m[1]!);
        for (const href of hrefs) {
          expect(href, `${query.scope} ${kind} profile link`).not.toMatch(/\/profiles?\b/i);
          expect(href, `${query.scope} ${kind} user link`).not.toMatch(/\/users?\//i);
          expect(href, `${query.scope} ${kind} id link`).not.toMatch(/userId|user_id/i);
        }
        expect(region, `${query.scope} ${kind} carries no Discord id`).not.toMatch(/\d{17,}/);
      }
    }
  });

  it("control: viewer-row highlight still marks exactly the viewer row per scope", () => {
    for (const scope of ["overall", "relative"] as const) {
      const html = renderBoard({ season: "all", scope, activity: null }, sampleRows());
      const rows = [...html.matchAll(/<tr\b[^>]*>[\s\S]*?<\/tr>/g)].map((m) => m[0]);
      const marked = rows.filter((row) => /^<tr\b[^>]*aria-current="true"/.test(row));
      expect(marked, `${scope} marks one row`).toHaveLength(1);
      expect(marked[0]).toContain(VIEWER);
      expect(marked[0]).toMatch(/>2<\//);
    }
  });
});
