import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FALLBACK_INVITE } from "../src/invite";
import { createMemorySessionStore } from "../src/sessions";
import { cookieFor, env, MEMBER, OUTSIDER } from "./helpers/member-data";
import app from "./helpers/site-app";

async function render(
  inviteUrl: string | undefined,
  session: typeof MEMBER | null,
  notice: "join_failed" | null,
) {
  const sessions = createMemorySessionStore();
  const headers = session ? { cookie: await cookieFor(sessions, session) } : undefined;
  const response = await app.request(
    notice ? "/?n=join_failed" : "/",
    { headers },
    {
      ...env,
      SESSION_STORE: sessions,
      DISCORD_INVITE_URL: inviteUrl,
    },
  );
  expect(response.status).toBe(200);
  return response.text();
}

const destinations = [
  { name: "missing configuration", url: undefined },
  { name: "blank configuration", url: "" },
  { name: "whitespace", url: " \t\n " },
  { name: "malformed URL", url: "not an invite" },
  { name: "JavaScript scheme", url: "javascript:alert(1)" },
  { name: "data scheme", url: "data:text/html,unsafe" },
  { name: "HTTP invite", url: "http://discord.gg/example" },
  { name: "protocol-relative invite", url: "//discord.gg/example" },
  { name: "lookalike host", url: "https://discord.gg.example.test/invite" },
  {
    name: "discord.gg campaign",
    url: "https://discord.gg/example?utm_source=web&utm_campaign=home#join",
  },
  {
    name: "discord.com campaign",
    url: "https://discord.com/invite/example?utm_source=web&utm_campaign=home#join",
  },
];

let now = Date.now();

beforeEach(() => {
  now += 600_000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe.each([
  { name: "guest recovery", session: null, notice: "join_failed" as const, links: 0 },
  { name: "member", session: MEMBER, notice: null, links: 1 },
  { name: "member recovery", session: MEMBER, notice: "join_failed" as const, links: 1 },
])("Home invite policy: $name", ({ session, notice, links }) => {
  it.each(destinations)("uses the existing destination for $name", async ({ url }) => {
    const destination = url?.includes("?utm_source=web") ? url : FALLBACK_INVITE;
    const html = await render(url, session, notice);
    const inviteLinks = [
      ...html.matchAll(
        /<a\b[^>]*href="(?!\/(?:discord|join)")([^"]*)"[^>]*>(Open Discord|Join with an invite link instead)<\/a>/g,
      ),
    ];
    expect(inviteLinks).toHaveLength(links);
    expect(inviteLinks.map((link) => link[1])).toEqual(
      Array(links).fill(destination.replaceAll("&", "&amp;")),
    );
    if (destination === FALLBACK_INVITE) expect(html).not.toContain(`href="${url}"`);
  });
});

it("normalizes the member invite link once", async () => {
  await render("javascript:alert(1)", MEMBER, "join_failed");
  expect(console.warn).toHaveBeenCalledTimes(1);
  expect(console.warn).toHaveBeenCalledWith("invite.config.unusable", {
    exception: "InviteConfigError",
  });
  expect(console.error).not.toHaveBeenCalled();
});

it.each([
  { name: "guest", session: null, join: true },
  { name: "signed-in nonmember", session: OUTSIDER, join: true },
  { name: "member", session: MEMBER, join: false },
])("preserves $name CTA visibility and recovery notice", async ({ session, join }) => {
  const html = await render(FALLBACK_INVITE, session, "join_failed");
  expect(html.includes('data-testid="join"')).toBe(join);
  expect(html.includes(`href="${FALLBACK_INVITE}">Open Discord`)).toBe(!join);
  expect(html.includes('data-testid="signin"')).toBe(session === null);
  expect(html.includes('data-testid="home-events-join"')).toBe(session === null);
  expect(html).toContain(
    "Signed in, but we couldn't add you to the Discord automatically. Use the invite link below.",
  );
  expect(html).toContain("Join with an invite link instead");
  expect(html).not.toContain("data-island");
});
