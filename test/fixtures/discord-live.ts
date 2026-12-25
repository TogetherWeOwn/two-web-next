import { createHash, createHmac, randomBytes } from "node:crypto";
import { FEED_PATH, type LiveFeed } from "../../src/discord-live/feed";
import type { LiveReading } from "../../src/discord-live/hub";

export const GUILD = "100000000000000900";
export const KEY = { id: "fixture-jobs", secret: "synthetic-live-feed-secret" };
export const ME = "900000000000000201";
export const FRIEND = "900000000000000202";
export const STRANGER = "900000000000000203";

/** One post from the bot: an open room, a private room that only FRIEND sees, and AFK. */
export function botFeed(overrides: Record<string, unknown> = {}) {
  const room = { position: 0, user_limit: 0, member_ids: [], occupied_since: null };
  const rooms: LiveFeed["voice"]["rooms"] = [
    {
      ...room,
      channel_id: "11",
      name: "Raid 1",
      user_limit: 10,
      member_ids: [ME, FRIEND, STRANGER],
      occupied_since: "2026-11-03T18:40:00Z",
      event_key: "raid-night-1",
    },
    {
      ...room,
      channel_id: "12",
      name: "Officers",
      viewer_ids: [FRIEND],
      member_ids: ["900000000000000204", "900000000000000205"],
    },
    { ...room, channel_id: "13", name: "Away", afk: true },
  ];
  return {
    v: 2,
    guild_id: GUILD,
    seq: 1_000,
    voice: { v: 1, observed_at: "2026-11-03T19:04:11Z", total_in_voice: 5, rooms },
    counts: { members: 54, online: 21, ranks: { prospect: 3, member: 40 } },
    scheduled_events: [],
    ...overrides,
  };
}

/** Signed the way the bot signs it. */
export function feedRequest(
  feed: unknown,
  {
    secret = KEY.secret,
    at = Date.now(),
    nonce = randomBytes(16).toString("hex"),
    origin = "",
  } = {},
): Request {
  const body = JSON.stringify(feed);
  const timestamp = String(Math.floor(at / 1000));
  const digest = createHash("sha256").update(body).digest("hex");
  const text = ["POST", FEED_PATH, timestamp, nonce, digest].join("\n");
  return new Request(`${origin || "https://site.example"}${FEED_PATH}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-TWO-Key-Id": KEY.id,
      "X-TWO-Timestamp": timestamp,
      "X-TWO-Nonce": nonce,
      "X-TWO-Signature": `sha256=${createHmac("sha256", secret).update(text).digest("hex")}`,
    },
    body,
  });
}

/** Stands in for the hub binding. */
export function liveEnv(read: (viewerId: string | null) => Promise<LiveReading> | LiveReading) {
  const siteChanged = async () => {};
  return {
    DISCORD_GUILD_ID: GUILD,
    LIVE_HUB: { getByName: () => ({ read: async (id: string | null) => read(id), siteChanged }) },
  } as never as { DISCORD_GUILD_ID: string; LIVE_HUB: DurableObjectNamespace<never> };
}
