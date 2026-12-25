import { describe, expect, it } from "vitest";
import { HOME_NOTICES } from "../src/home-copy";
import { renderHome } from "./helpers/home-page";
import { htmlText } from "./helpers/html-text";

const INVITE_URL = "https://discord.gg/invite";
const APP_URL = "https://next.example.test";

const kitMember = {
  userId: "member-1",
  username: "Member",
  avatar: null,
  member: true,
  moderator: false,
};

const NOTICE_RETRY_ANCHOR = /<a\b[^>]*data-testid="notice-retry"[^>]*>([\s\S]*?)<\/a>/g;
const EMPTY_LINK_ANCHOR = /<a\b[^>]*data-testid="home-events-empty-link"[^>]*>([\s\S]*?)<\/a>/g;
const GUEST_CTA_ANCHOR = /<a\b[^>]*data-testid="home-events-join"[^>]*>([\s\S]*?)<\/a>/g;

function anchorHref(anchor: string): string | null {
  return anchor.match(/href="([^"]*)"/)?.[1] ?? null;
}

function emptyCardScope(html: string, state: "empty" | "unavailable"): string {
  const marker = 'data-testid="home-events-empty"';
  const markerIndex = html.indexOf(marker);
  expect(markerIndex).toBeGreaterThan(-1);
  const openIndex = html.lastIndexOf("<div", markerIndex);
  expect(openIndex).toBeGreaterThan(-1);
  const tag = /<\/?div\b[^>]*>/g;
  tag.lastIndex = openIndex;
  let depth = 0;
  let end = -1;
  let match: RegExpExecArray | null;
  while ((match = tag.exec(html)) !== null) {
    depth += match[0].startsWith("</") ? -1 : 1;
    if (depth === 0) {
      end = match.index + match[0].length;
      break;
    }
  }
  expect(end).toBeGreaterThan(openIndex);
  const scope = html.slice(openIndex, end);
  expect(scope).toContain(`data-state="${state}"`);
  return scope;
}

function render(overrides: Record<string, unknown>) {
  return renderHome({
    nowMs: Date.UTC(2030, 6, 19, 12),
    session: null,
    sessionUnavailable: false,
    notice: null,
    joinResult: null,
    inviteUrl: INVITE_URL,
    appUrl: APP_URL,
    counts: { memberCount: null, onlineCount: null, ranks: [] },
    upcomingEvents: [],
    eventsUnavailable: false,
    featured: [],
    imageHosts: "",
    ...overrides,
  });
}

describe("acceptance: signin failure notices offer a retry (Kit)", () => {
  it.each([
    { notice: "signin_failed" as const, viewer: "guest", session: null },
    { notice: "signin_failed" as const, viewer: "member", session: kitMember },
    { notice: "signin_denied" as const, viewer: "guest", session: null },
    { notice: "signin_denied" as const, viewer: "member", session: kitMember },
    { notice: "signin_unavailable" as const, viewer: "guest", session: null },
    { notice: "signin_unavailable" as const, viewer: "member", session: kitMember },
  ])(
    "?n=$notice shows one /auth/discord retry under the notice ($viewer)",
    ({ notice, session }) => {
      const html = render({ notice, session });
      expect(html).toContain('data-testid="notice"');
      expect(html).toContain(HOME_NOTICES[notice]);
      const retries = [...html.matchAll(NOTICE_RETRY_ANCHOR)].map((m) => m[0]);
      expect(retries).toHaveLength(1);
      expect(anchorHref(retries[0]!)).toBe("/auth/discord");
      expect(html.indexOf('data-testid="notice"')).toBeLessThan(
        html.indexOf('data-testid="notice-retry"'),
      );
      expect(htmlText(retries[0]!)).toBe("Try signing in again");
    },
  );
});

describe("acceptance: empty schedule card links recovery (Kit)", () => {
  it.each([
    { state: "empty" as const, href: "/join", viewer: "guest", session: null },
    { state: "empty" as const, href: "/join", viewer: "member", session: kitMember },
    { state: "unavailable" as const, href: "/join", viewer: "guest", session: null },
    { state: "unavailable" as const, href: "/discord", viewer: "member", session: kitMember },
  ])(
    'data-state="$state" links $href inside the card ($viewer)',
    ({ state, href, session, viewer }) => {
      const html = render({ session, eventsUnavailable: state === "unavailable" });
      const scope = emptyCardScope(html, state);
      const links = [...scope.matchAll(EMPTY_LINK_ANCHOR)].map((m) => m[0]);
      expect(links).toHaveLength(1);
      expect(anchorHref(links[0]!)).toBe(href);
      expect(htmlText(links[0]!)).toBe(state === "empty" ? "Join the Discord" : "The Discord");
      const sentence =
        state === "empty"
          ? "Game nights get posted here. Join the Discord and you’ll hear about the next one."
          : "We couldn’t load the schedule. The Discord is still open — check there for the next game night.";
      expect(htmlText(scope)).toContain(sentence);
      if (viewer === "guest" && state === "unavailable") {
        const ctas = [...html.matchAll(GUEST_CTA_ANCHOR)].map((m) => m[0]);
        expect(ctas).toHaveLength(1);
        expect(anchorHref(ctas[0]!)).toBe("/join");
      } else {
        expect(html).not.toContain('data-testid="home-events-join"');
      }
    },
  );
});

describe("acceptance: other notices gain no retry link", () => {
  it.each(["joined", "already_member"] as const)(
    "Kit ?n=%s renders its sentence with no retry",
    (notice) => {
      const html = render({ notice });
      expect(html).toContain('data-testid="notice"');
      expect(html).toContain(HOME_NOTICES[notice]);
      expect(html).not.toContain('data-testid="notice-retry"');
    },
  );

  it.each([
    { viewer: "guest", session: null },
    { viewer: "member", session: kitMember },
  ])("Kit ?n=join_failed keeps its invite link and gains no retry ($viewer)", ({ session }) => {
    const html = render({ notice: "join_failed", session });
    expect(html).toContain(HOME_NOTICES.join_failed);
    expect(html).toContain("Join with an invite link instead");
    expect(html).toMatch(/href="\/join">Join with an invite link instead/);
    expect(html).not.toContain('data-testid="notice-retry"');
  });
});

describe("acceptance: notice copy is byte-identical", () => {
  it("pins every sentence at the shared source", () => {
    expect({ ...HOME_NOTICES }).toEqual({
      joined: "You're in. Welcome to the TWO Discord.",
      already_member: "Signed in. You're already in the TWO Discord.",
      join_failed:
        "Signed in, but we couldn't add you to the Discord automatically. Use the invite link below.",
      signin_failed: "Discord sign-in didn't complete. Please try again.",
      signin_denied:
        "You cancelled the Discord sign-in, so we didn't sign you in. Nothing changed — try again whenever you like.",
      signin_unavailable:
        "Discord did not answer just now, so we could not sign you in. This is on Discord, not you — please try again in a minute.",
      signout_incomplete:
        "This browser was already signed out, so we couldn't sign out your other devices. Sign in again to sign them out.",
    });
  });
});
