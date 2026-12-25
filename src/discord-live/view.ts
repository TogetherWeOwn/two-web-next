import type { Db } from "../db/index";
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
  const named = live.freshness !== "frozen" && rooms.some((room) => room.nameableIds?.length);
  return {
    audience: "member",
    snapshot: { ...age, rooms: await nameOccupants(named ? await openDb() : null, rooms) },
  };
}
