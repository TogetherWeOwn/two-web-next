import { z } from "zod";

/** The bot signs this exact path, so the bot and the site must change it together. */
export const FEED_PATH = "/internal/discord-live/v1/ingest";
/** Carries the signed-in member's Discord ID from the site to the hub. */
export const VIEWER_HEADER = "X-Live-Viewer";
/** Carries the throttle key of the address that opens a socket. */
export const CLIENT_HEADER = "X-Live-Client";

/** The bot posts at least every 10 seconds. */
export const FRESH_MS = 30_000;
export const FROZEN_MS = 120_000;
/** After this the last picture says nothing about now, so nobody sees it. */
export const DROPPED_MS = 10 * 60_000;

/** A smaller number could tell a visitor who is in voice. */
const GUEST_FLOOR = 5;

const snowflake = z.string().regex(/^[1-9]\d{0,19}$/);
const total = z.int().min(0).max(1_000_000);
const room = z.object({
  channel_id: snowflake,
  name: z.string().min(1).max(100),
  position: z.int32().nullable(),
  user_limit: z.uint32(),
  member_ids: z.array(snowflake).max(500),
  /** Absent when everyone in the server sees the room. */
  viewer_ids: z.array(snowflake).max(10_000).optional(),
  afk: z.boolean().optional(),
  occupied_since: z.iso.datetime().nullable(),
  event_key: z
    .string()
    .regex(/^[\w.:-]{1,200}$/)
    .optional(),
});
const feed = z.object({
  v: z.literal(2),
  guild_id: snowflake,
  seq: z.int().positive(),
  voice: z.object({
    v: z.literal(1),
    observed_at: z.iso.datetime(),
    total_in_voice: z.int().min(0).max(500),
    rooms: z.array(room).max(100),
  }),
  counts: z.object({
    members: total.nullable(),
    online: total.nullable(),
    ranks: z.record(z.string().regex(/^[a-z_]{1,32}$/), total).nullable(),
  }),
  /** Who in voice is hidden from leaderboards. Null or absent while the bot cannot tell. */
  hidden_ids: z.array(snowflake).max(500).nullish(),
  /** Discord's own event objects. `admitScheduledEvent` checks each one. */
  scheduled_events: z.array(z.unknown()).max(100).nullable(),
});
export type LiveFeed = z.infer<typeof feed>;

export function decodeFeed(bytes: ArrayBuffer, guildId: string): LiveFeed | null {
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
    const decoded = feed.safeParse(JSON.parse(text)).data;
    return decoded?.guild_id === guildId ? decoded : null;
  } catch {
    return null;
  }
}

export type Freshness = "fresh" | "aging" | "frozen";

export function freshness(ageMs: number): Freshness | null {
  if (ageMs >= DROPPED_MS) return null;
  return ageMs >= FROZEN_MS ? "frozen" : ageMs >= FRESH_MS ? "aging" : "fresh";
}

export type LiveRoom = {
  channelId: string;
  name: string;
  /** Everyone in the room, for its count only. */
  memberIds: string[];
  /**
   * Nobody while the bot cannot tell who is hidden. Absent from an older hub,
   * because a deploy moves the site Worker first.
   */
  nameableIds?: string[];
  occupiedSince: string | null;
  seats: number | null;
  eventKey?: string;
};
type LiveVoice =
  /** Visitors get the names of the open rooms, and one total when it hides everyone. */
  | { audience: "guest"; count: number | null; rooms: string[] }
  | { audience: "member"; rooms: LiveRoom[] };
export type LiveFacts = {
  voice: LiveVoice;
  counts: LiveFeed["counts"];
  scheduledEvents: unknown[] | null;
};

/** What one person may know. `viewerId` is a member's Discord ID, or null for anyone else. */
export function factsFor(state: LiveFeed, viewerId: string | null): LiveFacts {
  const rooms = state.voice.rooms.filter((entry) => !entry.afk);
  const hidden = state.hidden_ids && new Set(state.hidden_ids);
  const voice: LiveVoice =
    viewerId === null
      ? {
          audience: "guest",
          count: state.voice.total_in_voice < GUEST_FLOOR ? null : state.voice.total_in_voice,
          rooms: rooms.filter((entry) => !entry.viewer_ids).map((entry) => entry.name),
        }
      : {
          audience: "member",
          rooms: rooms
            .filter((entry) => !entry.viewer_ids || entry.viewer_ids.includes(viewerId))
            .map((entry) => ({
              channelId: entry.channel_id,
              name: entry.name,
              memberIds: entry.member_ids,
              nameableIds: hidden ? entry.member_ids.filter((id) => !hidden.has(id)) : [],
              occupiedSince: entry.occupied_since,
              seats: entry.user_limit || null,
              ...(entry.event_key && { eventKey: entry.event_key }),
            })),
        };
  return {
    voice,
    counts: state.counts,
    scheduledEvents: state.scheduled_events,
  };
}
