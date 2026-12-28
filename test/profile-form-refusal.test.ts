import { afterEach, describe, expect, it, vi } from "vitest";
import { createMemorySessionStore } from "../src/sessions";
import { cookieFor, env, MEMBER, OUTSIDER } from "./helpers/member-data";
import site from "./helpers/site-app";

// The buttons under "Your games" and "Steam" on a member's own profile. Each is a plain form or link.
const buttons: [name: string, path: string, form?: Record<string, string>][] = [
  ["Add game", "/account/games", { game: "alpha", list: "wishlist" }],
  ["Save sync preference", "/auth/steam/consent", { preference: "steam", sync: "1" }],
  ["Sync now", "/auth/steam/sync?from=profile", {}],
  ["Unlink Steam", "/auth/steam/unlink", {}],
  ["Link Steam account", "/auth/steam/login"],
];

async function press(
  [, path, form]: (typeof buttons)[number],
  { cookie = "", accept = "text/html,*/*;q=0.8", sessions = createMemorySessionStore() } = {},
) {
  const response = await site.request(
    path,
    {
      method: form ? "POST" : "GET",
      headers: { cookie, accept, origin: env.APP_URL, "sec-fetch-site": "same-origin" },
      ...(form && { body: new URLSearchParams(form) }),
    },
    {
      ...env,
      ACCOUNT_GAME_LISTS_ENABLED: "true",
      IGDB_GAMES_ENABLED: "true",
      STEAM_LINKING_ENABLED: "true",
      SESSION_STORE: sessions,
    },
  );
  expect(response.headers.get("cache-control")).toContain("no-store");
  return { response, status: response.status, body: await response.text() };
}

describe("a refused button on the member's own profile", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(buttons)("%s tells a signed-out member and links to sign-in", async (...button) => {
    // The session ended elsewhere while this page stayed open.
    const cookie = await cookieFor(createMemorySessionStore(), MEMBER);
    const { response, status, body } = await press(button, { cookie });
    expect(status).toBe(401);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(body).toContain("Your session expired");
    expect(body).toContain("Your change was not saved.");
    expect(body).toContain('href="/auth/discord?next=%2Fprofile"');
  });

  it("keeps Steam action URLs out of the recovery link's sign-in request", async () => {
    for (const button of buttons.filter(([, path]) => path.startsWith("/auth/steam/"))) {
      const { response, status } = await press(button);
      expect(status, button[0]).toBe(401);
      expect.soft(response.headers.get("referrer-policy"), button[0]).toBe("no-referrer");
    }
  });

  it("tells someone who left the server that membership is needed", async () => {
    const sessions = createMemorySessionStore();
    const cookie = await cookieFor(sessions, OUTSIDER);
    for (const button of buttons.filter(([name]) => name !== "Unlink Steam")) {
      const { status, body } = await press(button, { cookie, sessions });
      expect(status, button[0]).toBe(403);
      expect(body, button[0]).toContain("You do not have access to this");
    }
  });

  it("shows the outage page when a list change fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const sessions = createMemorySessionStore();
    const cookie = await cookieFor(sessions, MEMBER);
    const { response, status, body } = await press(buttons[0]!, { cookie, sessions });
    expect(status).toBe(503);
    expect(response.headers.get("retry-after")).toBeTruthy();
    expect(body).toContain("The site is temporarily unavailable.");
  });

  it("answers a script with JSON and never sends the Steam return address on", async () => {
    const { response, status, body } = await press(["callback", "/auth/steam/callback?state=x"], {
      accept: "application/json",
    });
    expect(status).toBe(401);
    expect(JSON.parse(body)).toMatchObject({ error: "unauthenticated" });
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  });
});
