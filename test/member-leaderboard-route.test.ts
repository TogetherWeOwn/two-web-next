// route-inventory: ALL /leaderboards/members
import { serializeSigned } from "./helpers/signed-cookie.mjs";
import { describe, expect, it } from "vitest";
import app from "./app";
import type { Env } from "../src/env";
import {
  type RankedMember,
  boardRows,
  parseActivityParam,
  parseScopeParam,
  RELATIVE_NEIGHBORS,
} from "../src/leaderboards/members";
import { createMemorySessionStore, hashToken, newSessionToken } from "../src/sessions";

const SESSION_SECRET = "test-session-secret-at-least-32-bytes-long";
const env: Env = {
  APP_URL: "https://next.example.test",
  DISCORD_CLIENT_ID: "client-id",
  DISCORD_GUILD_ID: "326474832151838730",
  DISCORD_INVITE_URL: "https://discord.gg/invite",
  DISCORD_CLIENT_SECRET: "client-secret",
  DISCORD_BOT_TOKEN: "bot-token",
  SESSION_SECRET,
};

const ranked = (n: number): RankedMember[] =>
  Array.from({ length: n }, (_, i) => ({
    userId: `1000000000000003${String(i).padStart(2, "0")}`,
    username: `member-${i}`,
    count: n - i,
  }));

describe("member leaderboard grammar", () => {
  it("defaults scope to overall and accepts relative", () => {
    expect(parseScopeParam(null)).toEqual({ ok: true, scope: "overall" });
    expect(parseScopeParam("overall")).toEqual({ ok: true, scope: "overall" });
    expect(parseScopeParam("relative")).toEqual({ ok: true, scope: "relative" });
  });

  it("names the friends deferral and rejects everything else", () => {
    const friends = parseScopeParam("friends");
    expect(friends.ok).toBe(false);
    if (!friends.ok) expect(friends.message).toMatch(/deferred/);
    for (const raw of ["", "ALL", "neighbors"]) expect(parseScopeParam(raw).ok).toBe(false);
  });

  it("normalizes one game and treats absent or blank as every game", () => {
    expect(parseActivityParam(null)).toEqual({ ok: true, game: null });
    expect(parseActivityParam("all")).toEqual({ ok: true, game: "all" });
    expect(parseActivityParam("")).toEqual({ ok: true, game: null });
    expect(parseActivityParam("   ")).toEqual({ ok: true, game: null });
    expect(parseActivityParam("  Chess ")).toEqual({ ok: true, game: "chess" });
    expect(parseActivityParam("a".repeat(100))).toEqual({ ok: true, game: "a".repeat(100) });
  });

  it("rejects over-long and control-bearing names", () => {
    for (const raw of ["a".repeat(101), "chess\u0000", "ch\u0007ess"])
      expect(parseActivityParam(raw).ok).toBe(false);
  });
});

describe("member leaderboard rows", () => {
  it("returns the whole ranking, numbered, for the overall scope", () => {
    const rows = boardRows(ranked(30), "overall", "x");
    expect(rows).toHaveLength(30);
    expect(rows[0]!.rank).toBe(1);
    expect(rows[29]!.rank).toBe(30);
  });

  it("centers the relative window on the viewer, at most 11 rows", () => {
    const board = ranked(30);
    const rows = boardRows(board, "relative", board[15]!.userId);
    expect(rows).toHaveLength(2 * RELATIVE_NEIGHBORS + 1);
    expect(rows.map((r) => r.rank)).toEqual([11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21]);
  });

  it("clamps the relative window at both edges instead of shifting it", () => {
    const board = ranked(30);
    expect(boardRows(board, "relative", board[0]!.userId).map((r) => r.rank)).toEqual([
      1, 2, 3, 4, 5, 6,
    ]);
    expect(boardRows(board, "relative", board[29]!.userId).map((r) => r.rank)).toEqual([
      25, 26, 27, 28, 29, 30,
    ]);
  });

  it("gives an unranked viewer no relative rows", () => {
    expect(boardRows(ranked(5), "relative", "100000000000000999")).toEqual([]);
  });
});

async function memberSession() {
  const store = createMemorySessionStore();
  const token = newSessionToken();
  await store.create({
    tokenHash: await hashToken(token),
    userId: "100000000000000201",
    username: "zxq-gate-member",
    avatar: null,
    member: true,
    moderator: false,
    expiresAt: new Date(Date.now() + 3600_000),
  });
  const cookie = (
    await serializeSigned("__Host-two_session", token, SESSION_SECRET, {
      path: "/",
      secure: true,
      httpOnly: true,
      sameSite: "Lax",
    })
  ).split(";")[0]!;
  return { store, cookie };
}

describe("member leaderboard write methods", () => {
  it("does not let a guest write verb reach the board", async () => {
    const res = await app.request("/leaderboards/members", { method: "POST" }, env);
    expect(res.status).not.toBe(200);
    expect(await res.text()).not.toContain("Member leaderboard");
  });

  it("never serves the board to a member on a write verb", async () => {
    const { store, cookie } = await memberSession();
    const res = await app.request(
      "/leaderboards/members",
      { method: "POST", headers: { cookie } },
      { ...env, SESSION_STORE: store },
    );
    expect(res.status).not.toBe(200);
    expect(await res.text()).not.toContain("Member leaderboard");
  });
});

describe("member board pages", () => {
  it.each(["", "?season=bogus"])(
    "marks Leaderboard as the current page for /leaderboards/members%s",
    async (query) => {
      const { store, cookie } = await memberSession();
      const response = await app.request(
        `/leaderboards/members${query}`,
        { headers: { cookie } },
        { ...env, SESSION_STORE: store },
      );
      expect(response.status).toBe(query ? 400 : 200);
      const html = await response.text();
      const nav = html.match(/<nav[^>]*aria-label="Primary"[^>]*>([\s\S]*?)<\/nav>/)?.[1];
      expect(nav).toMatch(/<a[^>]*href="\/leaderboards\/members"[^>]*aria-current="page"/);
      expect(nav).toMatch(/<a(?![^>]*aria-current)[^>]*href="\/events"[^>]*>/);
    },
  );
});
