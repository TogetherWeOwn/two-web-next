import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createKitSsrRenderer, type RenderPage } from "./helpers/kit-ssr-render";

// The deploy-wide deals bit reaches the header the way it reaches the footers:
// root layout data -> provideDealsLink -> dealsLink(). These renders prove the
// Game deals link follows that bit in both header variants, and that the flag-off
// header markup is identical to a header rendered with no layout at all. SSR
// hydration comments (<!--[0--> and friends) only record which {#if} branch
// ran, so they are stripped before markup is compared.

const ON = { requestId: undefined, restoredWrite: false, dealsLinked: true };
const OFF = { requestId: undefined, restoredWrite: false };

let renderHeader: RenderPage;
let renderError: RenderPage;
let cleanups: Array<() => void> = [];

beforeAll(async () => {
  const header = await createKitSsrRenderer("test/fixtures/kit-header-deals.svelte");
  const error = await createKitSsrRenderer("test/fixtures/kit-header-deals-error.svelte");
  renderHeader = header.renderPage;
  renderError = error.renderPage;
  cleanups = [header.cleanup, error.cleanup];
});

afterAll(() => {
  for (const cleanup of cleanups) cleanup();
});

const markup = (html: string) => html.replace(/<!--[\s\S]*?-->/g, "");

type Link = { href: string; text: string; current: string | null };

function primaryNav(html: string): { markup: string; links: Link[] } {
  const nav = html.match(/<nav\b[^>]*aria-label="Primary"[^>]*>[\s\S]*?<\/nav>/)?.[0];
  if (!nav) throw new Error("Primary nav not rendered");
  const links = [...nav.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)].map(
    ([, attrs = "", inner = ""]) => ({
      href: attrs.match(/\bhref="([^"]*)"/)?.[1] ?? "",
      text: inner.replace(/<[^>]*>/g, "").trim(),
      current: attrs.match(/\baria-current="([^"]*)"/)?.[1] ?? null,
    }),
  );
  return { markup: nav, links };
}

const variants = [
  { name: "classic header", header: {}, board: "Leaderboard" },
  { name: "ember header", header: { ember: true }, board: "Ladder" },
] as const;

describe.each(variants)("$name deals link", ({ header, board }) => {
  it("adds Game deals to the Primary nav when the layout enables it, once, inside the menu sheet", () => {
    const html = renderHeader(ON, { header });
    const { links } = primaryNav(html);
    expect(links.filter((link) => link.href === "/deals")).toEqual([
      { href: "/deals", text: "Game deals", current: null },
    ]);
    expect(html.match(/href="\/deals"/g)).toHaveLength(1);
    const sheet = html.match(/<div class="menu-sheet"[\s\S]*<\/div>/)?.[0] ?? "";
    expect(sheet).toContain('href="/deals"');
    expect(html.indexOf('class="menu-toggle"')).toBeLessThan(html.indexOf('href="/deals"'));
  });

  it("keeps keyboard order: Home, Events, member board, Game deals, About (ember only)", () => {
    const labels = (data: unknown, props: Record<string, unknown>) =>
      primaryNav(
        renderHeader(data as Record<string, unknown>, { header: { ...header, ...props } }),
      ).links.map((link) => link.text);
    const tail = "ember" in header ? ["Game deals", "About"] : ["Game deals"];
    expect(labels(ON, {})).toEqual(["Home", "Events", ...tail]);
    expect(labels(ON, { member: true })).toEqual(["Home", "Events", board, ...tail]);
    // Account controls follow the whole Primary nav, so tab order stays nav then account.
    const html = renderHeader(ON, { header });
    expect(html.indexOf('href="/deals"')).toBeLessThan(html.indexOf('aria-label="Account"'));
    expect(html).not.toMatch(/tabindex="[1-9]/);
  });

  it("marks only the Game deals link current when it is the active page", () => {
    const { links } = primaryNav(renderHeader(ON, { header: { ...header, activeNav: "deals" } }));
    expect(links.filter((link) => link.current)).toEqual([
      { href: "/deals", text: "Game deals", current: "page" },
    ]);
  });

  it("leaves aria-current on the existing links when another page is active", () => {
    const events = primaryNav(
      renderHeader(ON, { header: { ...header, activeNav: "events" } }),
    ).links;
    expect(events.filter((link) => link.current)).toEqual([
      { href: "/events", text: "Events", current: "page" },
    ]);
    const event = primaryNav(renderHeader(ON, { header: { ...header, activeNav: "event" } })).links;
    expect(event.filter((link) => link.current)).toEqual([
      { href: "/events", text: "Events", current: "location" },
    ]);
  });

  it("renders exactly as before when the bit is off, absent or there is no layout", () => {
    const baseline = markup(renderHeader({}, { header, bare: true }));
    for (const html of [
      renderHeader(OFF, { header }),
      renderHeader(undefined as never, { header }),
    ]) {
      expect(markup(html)).toBe(baseline);
    }
    expect(baseline).not.toContain("/deals");
    expect(baseline).not.toContain("Game deals");
    for (const activeNav of ["home", "events", "event", "leaderboard"] as const) {
      const props = { header: { ...header, activeNav, member: true } };
      expect(markup(renderHeader(OFF, props))).toBe(
        markup(renderHeader({}, { ...props, bare: true })),
      );
      expect(renderHeader(OFF, props)).not.toContain("/deals");
    }
  });

  it("is the only difference between the flag-on and flag-off header", () => {
    const off = markup(renderHeader(OFF, { header }));
    const on = markup(renderHeader(ON, { header }));
    const spaced = (html: string) => html.replace(/\s+/g, " ");
    expect(spaced(on.replace('<a href="/deals">Game deals</a>', ""))).toBe(spaced(off));
  });
});

describe("error pages", () => {
  const nav = (data: unknown) => primaryNav(renderError(data as Record<string, unknown>));

  it("keep the header exactly as before while the bit is off", () => {
    for (const data of [OFF, undefined]) {
      const { links, markup } = nav(data);
      expect(links.map((link) => link.text)).toEqual(["Home", "Events"]);
      expect(markup).not.toContain("/deals");
    }
  });

  it("follow the same deploy-wide bit as the footer when it is on", () => {
    // ErrorShell renders through Shell, so it carries the same SiteHeader (and
    // SiteFooter) as every Kit page; the link appears wherever the footer's does.
    expect(nav(ON).links.map((link) => link.text)).toEqual(["Home", "Events", "Game deals"]);
    expect(renderError(ON)).toMatch(/<footer\b[\s\S]*href="\/deals"[\s\S]*<\/footer>/);
  });
});
