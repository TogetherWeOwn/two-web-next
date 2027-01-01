import type { Db } from "../db/index";
import type { Env } from "../env";
import { readHiddenSnapshot, readHidesRevision, withBotHideReads } from "../leaderboards/hidden";
import { refuseMemberRead } from "../member-reads";
import type { Freshness } from "./feed";
import type { LiveReading } from "./hub";
import { nameOccupants, type ShownRoom } from "./people";

type Age = { freshness: Freshness; ageMs: number };
/** `snapshot: null` means the numbers are down, and the page says so. */
export type VoiceView =
  | {
      audience: "guest";
      /** `count: null` means too few people to say how many. */
      snapshot: (Age & { count: number | null; rooms: readonly string[] }) | null;
    }
  | { audience: "member"; snapshot: (Age & { rooms: readonly ShownRoom[] }) | null };

/**
 * The live voice rooms for one page. Undefined while live data is switched off.
 * An event's page passes `eventKey` and gets only that event's rooms. Call it
 * inside the page's member-read boundary, which records whose names were read.
 */
export async function voiceView(
  live: LiveReading | null,
  member: boolean,
  openDb: () => Promise<Db | null>,
  eventKey?: string,
  env?: Env,
): Promise<VoiceView | undefined> {
  if (!live) return undefined;
  const audience = member ? "member" : "guest";
  if (!live.facts || live.facts.voice.audience !== audience) return { audience, snapshot: null };
  const { voice } = live.facts;
  const age = { freshness: live.freshness, ageMs: live.ageMs };
  if (voice.audience === "guest")
    return { audience: "guest", snapshot: { ...age, count: voice.count, rooms: voice.rooms } };
  const rooms = eventKey ? voice.rooms.filter((room) => room.eventKey === eventKey) : voice.rooms;
  // A frozen picture cannot tell who has hidden since, so it names nobody.
  const named =
    env && live.freshness !== "frozen" && rooms.some((room) => room.nameableIds?.length);
  if (!named)
    return { audience: "member", snapshot: { ...age, rooms: await nameOccupants(null, rooms) } };
  // Confirm hides against the bot database, not just the hub's cached picture,
  // so a Discord hide before a lifted Web opt-out never exposes a name.
  const shown = await withBotHideReads(env, async (bot) => {
    const snapshot = await readHiddenSnapshot(bot, env.DISCORD_GUILD_ID).catch(() => null);
    if (!snapshot) return nameOccupants(null, rooms);
    const hidden = new Set(snapshot.hidden);
    const filtered = rooms.map((room) => ({
      ...room,
      nameableIds: (room.nameableIds ?? []).filter((id) => !hidden.has(id)),
    }));
    if (!filtered.some((room) => room.nameableIds.length > 0)) return nameOccupants(null, filtered);
    const db = await openDb();
    if (!db) return nameOccupants(null, filtered);
    const namedRooms = await nameOccupants(db, filtered);
    const current = await readHidesRevision(bot, env.DISCORD_GUILD_ID).catch(refuseMemberRead);
    if (current !== snapshot.revision) refuseMemberRead();
    return namedRooms;
  });
  return {
    audience: "member",
    snapshot: { ...age, rooms: shown ?? (await nameOccupants(null, rooms)) },
  };
}
