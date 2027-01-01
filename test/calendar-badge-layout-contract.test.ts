import { existsSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { checkEventsBadgeCss } from "../ci/check-events-badge-layout.mjs";
import { gameRecoveryFixture, gameRow, kitCalendarStyles } from "./helpers/calendar-game-recovery";

const root = resolve(import.meta.dirname, "..");
const eventsCssPath = resolve(root, "web/src/lib/events.css");
const eventsCss = readFileSync(eventsCssPath, "utf8");
const publicRoot = resolve(root, "public");

const GRID_BADGE_BLOCK = `.events-page [data-cal-jump] .schedule-badge {
  display: block;
  width: fit-content;
  max-width: 100%;
  margin-top: 4px;
  padding: 1px 4px;
}`;

function servedStylesheetText(html: string) {
  const hrefs = [...html.matchAll(/<link\b[^>]*rel="stylesheet"[^>]*href="([^"]+)"[^>]*>/g)].map(
    (match) => match[1]!,
  );
  const chunks: string[] = [];
  const unresolved: string[] = [];
  for (const href of hrefs) {
    const pathname = href.split("?")[0]!;
    const bundled =
      kitCalendarStyles.get(pathname) ?? kitCalendarStyles.get(`/${basename(pathname)}`);
    if (bundled !== undefined) {
      chunks.push(bundled);
      continue;
    }
    const file = resolve(publicRoot, `.${pathname.startsWith("/") ? pathname : `/${pathname}`}`);
    if (file.startsWith(`${publicRoot}/`) && existsSync(file)) {
      chunks.push(readFileSync(file, "utf8"));
      continue;
    }
    unresolved.push(href);
  }
  return { hrefs, unresolved, css: chunks.join("\n") };
}

describe("calendar status badge structural CSS contract", () => {
  it("enforces whole-word non-clipping badge rules on the stylesheets actually served by /events", async () => {
    const fixture = gameRecoveryFixture({
      upcomingRows: [
        {
          ...gameRow(1, "Chess"),
          title: "Cooperative expedition",
          startsAt: new Date("2099-05-04T20:00:00Z"),
          endsAt: new Date("2099-05-10T22:00:00Z"),
        },
      ],
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2099-05-05T21:00:00Z"));
    try {
      for (const path of [
        "/events?view=calendar&month=2099-05",
        "/events?view=list&month=2099-05",
      ]) {
        const html = await (await fixture.render(path)).text();
        expect(html).toContain('data-testid="event-ongoing"');
        const { hrefs, unresolved, css } = servedStylesheetText(html);
        expect(hrefs.length).toBeGreaterThan(0);
        expect(unresolved).toEqual([]);
        expect(checkEventsBadgeCss(css, path)).toEqual([]);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects the pre-fix #3668 CSS that split badges mid-word from 320 to 768px", () => {
    const preFix3668 = eventsCss
      .replace("  overflow-wrap: normal;\n  word-break: normal;\n", "")
      .replace("min-width: 48rem;", "min-width: 42rem;")
      .replace("@container (width < 48rem)", "@container (width < 42rem)")
      .replace(
        GRID_BADGE_BLOCK,
        `.events-page [data-cal-jump] .schedule-badge {
  display: block;
  width: fit-content;
  max-width: 100%;
  margin-top: 4px;
  padding: 1px 6px;
}`,
      );
    const errors = checkEventsBadgeCss(preFix3668, "pr-3668-before");
    expect(errors.join("\n")).toMatch(/overflow-wrap: normal/);
    expect(errors.join("\n")).toMatch(/word-break: normal/);
    expect(errors.join("\n")).toMatch(/min-width \(42rem/);
  });

  it("rejects the prior 42rem floor without max-width containment that overflowed chips by 6.8px", () => {
    const priorMain = eventsCss
      .replace("  overflow-wrap: normal;\n  word-break: normal;\n", "")
      .replace("min-width: 48rem;", "min-width: 42rem;")
      .replace("@container (width < 48rem)", "@container (width < 42rem)")
      .replace(
        GRID_BADGE_BLOCK,
        `.events-page [data-cal-jump] .schedule-badge {
  display: block;
  width: fit-content;
  margin-top: 4px;
  padding: 1px 4px;
  overflow-wrap: normal;
}`,
      );
    const errors = checkEventsBadgeCss(priorMain, "prior-main");
    expect(errors.join("\n")).toMatch(/overflow-wrap: normal/);
    expect(errors.join("\n")).toMatch(/max-width: 100%/);
    expect(errors.join("\n")).toMatch(/min-width \(42rem/);
  });

  it("rejects a @container-only fix that leaves 768px unprotected", () => {
    const containerOnly = eventsCss
      .replace("  overflow-wrap: normal;\n  word-break: normal;\n", "")
      .replace("min-width: 48rem;", "min-width: 42rem;")
      .replace(
        /@container \(width < 48rem\)[^{]*\{/,
        `@container (width < 42rem) {\n  .events-page [data-cal-jump] .schedule-badge { overflow-wrap: normal; word-break: normal; }`,
      );
    const errors = checkEventsBadgeCss(containerOnly, "container-only");
    expect(errors.join("\n")).toMatch(/unconditional \.events-page :is\(\.schedule-badge/);
    expect(errors.join("\n")).toMatch(/min-width \(42rem/);
  });

  it.each([
    [
      "white-space: nowrap",
      ".events-page [data-cal-jump] .schedule-badge { white-space: nowrap; }",
    ],
    ["overflow: hidden", ".events-page [data-cal-jump] .schedule-badge { overflow: hidden; }"],
    ["overflow: clip", ".events-page [data-cal-jump] .schedule-badge { overflow: clip; }"],
    [
      "two-value overflow",
      ".events-page [data-cal-jump] .schedule-badge { overflow: visible hidden; max-height: 4px; }",
    ],
    [
      "narrow mobile badge cap",
      "@media (max-width: 780px) { .events-page [data-cal-jump] .schedule-badge { max-width: 40px; } }",
    ],
    [
      "reduced mobile grid floor",
      '@media (max-width: 780px) { .events-page [data-testid="events-calendar-grid"] { min-width: 30rem; } }',
    ],
    ["overflow-x: hidden", ".events-page [data-cal-jump] { overflow-x: hidden; }"],
    ["text-overflow: ellipsis", ".events-page .schedule-badge { text-overflow: ellipsis; }"],
    [
      "overflow-wrap: anywhere",
      ".events-page [data-cal-jump] .schedule-badge { overflow-wrap: anywhere; }",
    ],
    [
      "word-break: break-all",
      ".events-page [data-cal-jump] .schedule-badge { word-break: break-all; }",
    ],
  ])("rejects %s regressions on calendar chips and badges", (_label, addition) => {
    const errors = checkEventsBadgeCss(`${eventsCss}\n${addition}`, "mutation");
    expect(errors.length).toBeGreaterThan(0);
  });

  it("rejects inflated cell padding and mismatched @container thresholds", () => {
    const inflatedPadding = eventsCss.replace(
      '.events-page [data-testid="events-calendar-grid"] :is(th, td) {\n  padding: 8px;',
      '.events-page [data-testid="events-calendar-grid"] :is(th, td) {\n  padding: 16px;',
    );
    expect(checkEventsBadgeCss(inflatedPadding, "padding").join("\n")).toMatch(/content box/);

    const mismatchedContainer = eventsCss.replace(
      "@container (width < 48rem)",
      "@container (width < 42rem)",
    );
    expect(checkEventsBadgeCss(mismatchedContainer, "container").join("\n")).toMatch(
      /@container \(width < 48rem\)/,
    );
  });

  it("rejects removing or weakening the font-relative column floor and scroll-hint threshold", () => {
    const fixedWidthOnly = eventsCss.replace("width: max(100%, 7 * (9ch + 44px));", "width: 100%;");
    expect(checkEventsBadgeCss(fixedWidthOnly, "fixed-width").join("\n")).toMatch(
      /font-relative width floor/,
    );

    const tooNarrowCh = eventsCss
      .replace("width: max(100%, 7 * (9ch + 44px));", "width: max(100%, 7 * (7ch + 44px));")
      .replace("calc(7 * (9ch + 44px))", "calc(7 * (7ch + 44px))");
    expect(checkEventsBadgeCss(tooNarrowCh, "narrow-ch").join("\n")).toMatch(/below the 9ch/);

    const missingFontThreshold = eventsCss.replace(
      "@container (width < 48rem) or (width < calc(7 * (9ch + 44px)))",
      "@container (width < 48rem)",
    );
    expect(checkEventsBadgeCss(missingFontThreshold, "missing-font-threshold").join("\n")).toMatch(
      /font-relative threshold/,
    );

    const weakenedConditionalWidth = `${eventsCss}\n@media (max-width: 780px) { .events-page [data-testid="events-calendar-grid"] { width: 100%; } }`;
    expect(checkEventsBadgeCss(weakenedConditionalWidth, "cond-width").join("\n")).toMatch(
      /weakens the calendar grid font-relative width/,
    );

    const laterInlineSize = `${eventsCss}\n.events-page [data-testid="events-calendar-grid"] { inline-size: 100%; }`;
    expect(checkEventsBadgeCss(laterInlineSize, "inline-size").join("\n")).toMatch(
      /font-relative width floor/,
    );

    const laterMinInlineSize = `${eventsCss}\n.events-page [data-testid="events-calendar-grid"] { min-inline-size: 30rem; }`;
    expect(checkEventsBadgeCss(laterMinInlineSize, "min-inline-size").join("\n")).toMatch(
      /min-width \(30rem/,
    );

    const importantWidthOverride = eventsCss.replace(
      "width: max(100%, 7 * (9ch + 44px));",
      "width: 100% !important;\n  inline-size: max(100%, 7 * (9ch + 44px));",
    );
    expect(
      checkEventsBadgeCss(importantWidthOverride, "important-width-override").join("\n"),
    ).toMatch(/font-relative width floor/);

    for (const spaced of ["width: 100% ! important;", "width: 100% !/**/important;"]) {
      const override = eventsCss.replace(
        "width: max(100%, 7 * (9ch + 44px));",
        `${spaced}\n  inline-size: max(100%, 7 * (9ch + 44px));`,
      );
      expect(checkEventsBadgeCss(override, spaced).join("\n")).toMatch(/font-relative width floor/);
    }
  });

  it("keeps passing when unrelated styling, comments, or formatting change", () => {
    const refactored = `/* comment with overflow: hidden */\n${eventsCss.replace(
      "margin-top: 4px;",
      "margin-top: 6px; /* color tweak */",
    )}`;
    expect(checkEventsBadgeCss(refactored, "refactored")).toEqual([]);
  });
});
