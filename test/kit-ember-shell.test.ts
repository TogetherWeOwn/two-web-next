import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createKitSsrRenderer, type RenderPage } from "./helpers/kit-ssr-render";

let renderPage: RenderPage;
let cleanup: () => void;

beforeAll(async () => {
  ({ renderPage, cleanup } = await createKitSsrRenderer("test/fixtures/kit-ember-shell.svelte"));
});
afterAll(() => cleanup?.());

const shell = (props: Record<string, unknown> = {}, site: Record<string, unknown> = {}) =>
  renderPage({ requestId: undefined, restoredWrite: false, ...site }, { shell: props });
const part = (html: string, pattern: RegExp) => html.match(pattern)?.[0] ?? "";
const header = (html: string) => part(html, /<header\b[\s\S]*?<\/header>/);
const footer = (html: string) => part(html, /<footer\b[\s\S]*?<\/footer>/);
const links = (html: string, label: string) =>
  [
    ...part(html, new RegExp(`<nav\\b[^>]*aria-label="${label}"[\\s\\S]*?</nav>`)).matchAll(
      /<a\b[^>]*href="([^"]*)"([^>]*)>([^<]*)<\/a>/g,
    ),
  ].map(([, href = "", attributes = "", text = ""]) => ({
    href,
    text,
    current: attributes.match(/aria-current="([^"]*)"/)?.[1],
  }));
const primary = (html: string) => links(html, "Primary").map((link) => link.text);

const member = { username: "Vic", member: true, moderator: false };

describe("Ember shell", () => {
  it("orders one skip link, header, main content and footer", () => {
    const html = shell();
    expect(html.match(/href="#main"/g)).toHaveLength(1);
    expect(html.match(/<main\b/g)).toHaveLength(1);
    expect(html).toMatch(/<main\b[^>]*id="main"[^>]*tabindex="-1"/);
    expect(html.indexOf('href="#main"')).toBeLessThan(html.indexOf("<header"));
    expect(html.indexOf("<header")).toBeLessThan(html.indexOf("<main"));
    expect(html.indexOf("<main")).toBeLessThan(html.indexOf("<footer"));
    expect(html).toContain("Shell content");
  });

  it("tells a returning visitor that an expired write was not saved, before the page", () => {
    expect(shell()).not.toContain('data-testid="auth-error"');
    const html = shell({ restoredWrite: true });
    expect(html).toContain("Your earlier changes were not saved.");
    expect(html.indexOf('data-testid="auth-error"')).toBeLessThan(html.indexOf("Shell content"));
  });

  it("opens the menu with the browser's own popover, so it needs no script", () => {
    const html = header(shell());
    expect(html).toMatch(/<div\b[^>]*id="site-menu"[^>]*popover/);
    expect(html).toMatch(/<button\b[^>]*popovertarget="site-menu"[^>]*aria-label="Menu"/);
    expect(shell()).not.toContain("<script src=");
  });
});

describe("Ember header", () => {
  it("offers guests Events, About and Join, and sign-in that returns to the page", () => {
    const html = shell({ activeNav: "events", loginReturnTo: "/events" });
    expect(primary(html)).toEqual(["Events", "About", "Join"]);
    expect(header(html)).toContain('href="/auth/discord?next=%2Fevents" data-testid="signin"');
    expect(header(html)).toContain('class="ember-join" href="/join"');
    expect(header(shell())).toContain('href="/auth/discord" data-testid="signin"');
  });

  it("gives members their boards, name and sign-out instead of Join", () => {
    const html = shell({}, { viewer: member });
    expect(primary(html)).toEqual(["Events", "Ladder", "Members", "Hot zones", "About"]);
    expect(links(html, "Account")).toEqual([{ href: "/profile", text: "Vic", current: undefined }]);
    expect(header(html)).toMatch(/<form method="post" action="\/logout">[\s\S]*Sign out/);
    expect(header(html)).not.toContain('href="/join"');
    expect(header(html)).not.toContain('data-testid="signin"');
  });

  it("names a signed-in visitor outside the server without linking a profile", () => {
    const html = header(shell({}, { viewer: { ...member, member: false } }));
    expect(html).toContain('<span class="ember-who">Vic</span>');
    expect(html).not.toContain('href="/profile"');
    expect(html).not.toContain('href="/leaderboards/members"');
    expect(html).toContain('class="ember-join" href="/join"');
    expect(html).toContain("Sign out");
  });

  it("links the admin pages for moderators only", () => {
    expect(primary(shell({}, { viewer: { ...member, moderator: true } }))).toContain("Admin");
    expect(primary(shell({}, { viewer: member }))).not.toContain("Admin");
  });

  it("does not say who is signed in while a page checks the account", () => {
    const html = shell({ hideName: true }, { viewer: { ...member, moderator: true } });
    expect(header(html)).not.toContain("Vic");
    expect(primary(html)).not.toContain("Admin");
    expect(links(html, "Account")[0]).toMatchObject({ href: "/profile", text: "Your profile" });
  });

  it("keeps Join but drops sign-in on outage pages", () => {
    const html = header(shell({ hideSignIn: true }));
    expect(html).not.toContain("/auth/discord");
    expect(html).not.toContain('aria-label="Account"');
    expect(html).toContain('class="ember-join" href="/join"');
  });

  it("marks the current page, and only a location for one event", () => {
    const current = (activeNav: string) =>
      links(shell({ activeNav }, { viewer: member, dealsLinked: true }), "Primary")
        .filter((link) => link.current)
        .map((link) => [link.text, link.current]);
    expect(current("events")).toEqual([["Events", "page"]]);
    expect(current("event")).toEqual([["Events", "location"]]);
    expect(current("leaderboard")).toEqual([["Ladder", "page"]]);
    expect(current("hotzones")).toEqual([["Hot zones", "page"]]);
    expect(current("deals")).toEqual([["Game deals", "page"]]);
    expect(current("about")).toEqual([["About", "page"]]);
    expect(current("home")).toEqual([]);
    expect(header(shell({ activeNav: "home" }))).toMatch(/href="\/"[^>]*aria-current="page"/);
  });
});

describe("Ember footer", () => {
  it("names the operator and links every community and legal page", () => {
    const html = footer(shell());
    expect(html).toContain("Together We Own · adult gaming community");
    expect(html).toContain("© TWO Gaming LLC");
    expect(html).not.toMatch(/\b(19|20)\d{2}\b/);
    expect(links(html, "Footer").map((link) => [link.href, link.text])).toEqual([
      ["/about", "About"],
      ["/faq", "FAQ"],
      ["/rules", "House rules"],
      ["/privacy", "Privacy"],
      ["/terms", "Terms"],
    ]);
  });

  it("credits IGDB only on pages that use its data", () => {
    expect(footer(shell())).not.toContain("igdb.com");
    expect(footer(shell({ credited: true }))).toMatch(
      /href="https:\/\/www\.igdb\.com"[^>]*>Game data by IGDB\.com<\/a>/,
    );
  });
});

describe("Game deals link", () => {
  it("shows in the header and footer when the deployment enables it, and nowhere otherwise", () => {
    const on = shell({}, { dealsLinked: true });
    expect(primary(on)).toEqual(["Events", "Game deals", "About", "Join"]);
    expect(footer(on)).toMatch(/<a href="\/deals">Game deals<\/a>/);
    for (const site of [{}, { dealsLinked: false }])
      expect(shell({}, site)).not.toContain('href="/deals"');
  });
});
