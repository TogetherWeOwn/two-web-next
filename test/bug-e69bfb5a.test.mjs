import postgres from "postgres";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { LiveHub } from "../src/discord-live/hub";
import app from "./app";
import { botFeed, feedRequest, GUILD, KEY } from "./fixtures/discord-live";
import { htmlText } from "./helpers/html-text";

vi.mock("postgres", () => ({ default: vi.fn() }));
vi.mock("cloudflare:workers", async (original) => ({
  ...(await original()),
  DurableObject: class {
    constructor(ctx, env) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

async function homeCounts(env) {
  const response = await app.request("/", {}, env);
  expect(response.status).toBe(200);
  const html = await response.text();
  const counts = html.match(/<p\b[^>]*data-testid="member-count"[^>]*>.*?<\/p>/s);
  expect(counts).not.toBeNull();
  return htmlText(counts[0]);
}

async function visitWithStoredCount(storedOnline) {
  const row = {
    human_member_count: "7",
    online_count: String(storedOnline),
    counts_updated_at: new Date(Date.now() - 10_000).toISOString(),
  };
  const sql = async ([query]) => (query.includes("web_v1.live_counts") ? [row] : []);
  sql.end = async () => {};
  postgres.mockReturnValue(sql);

  const hub = new LiveHub(
    { getWebSockets: () => [] },
    { DISCORD_GUILD_ID: GUILD, BOT_KEY_ID: KEY.id, BOT_SHARED_SECRET: KEY.secret },
  );
  const env = {
    APP_URL: "https://site.example",
    DISCORD_INVITE_URL: "https://discord.gg/example",
    DISCORD_GUILD_ID: GUILD,
    LIVE_HUB: { getByName: () => hub },
    BOT_DATABASE_URL: `postgres://fixture.test/counts-${storedOnline}`,
  };

  async function afterUpdate(seq, online) {
    const feed = botFeed({ seq, counts: { members: 8, online, ranks: null } });
    const response = await app.request(feedRequest(feed), undefined, env);
    expect(response.status).toBe(204);
    const text = await homeCounts(env);
    expect(text).toMatch(/^8 members\b/);
    return text;
  }

  const stored = await homeCounts(env);
  const unknown = await afterUpdate(1, null);
  const explicitZero = await afterUpdate(2, 0);
  return { stored, unknown, explicitZero };
}

let zero;
let positive;
beforeAll(async () => {
  vi.useFakeTimers({ now: Date.parse("2026-11-03T19:04:12Z") });
  zero = await visitWithStoredCount(0);
  positive = await visitWithStoredCount(3);
});
afterAll(() => vi.useRealTimers());

it("shows stored online counts and honors an explicit zero from Discord", () => {
  expect(zero.stored).toBe("7 members · 0 online");
  expect(positive.stored).toBe("7 members · 3 online");
  expect(zero.explicitZero).toBe("8 members · 0 online");
  expect(positive.explicitZero).toBe("8 members · 0 online");
});

it("bug e69bfb5a: the homepage keeps the stored online count when Discord only updates members", () => {
  expect([zero.unknown, positive.unknown]).toEqual([
    "8 members · 0 online",
    "8 members · 3 online",
  ]);
});
