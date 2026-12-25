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
 * The live voice rooms for one page, with how many people are in each but not
 * who. Undefined while live data is switched off.
 */
export async function voiceView(
  live: LiveReading | null,
  member: boolean,
  _openDb: () => Promise<Db | null>,
): Promise<VoiceView | undefined> {
  if (!live) return undefined;
  const audience = member ? "member" : "guest";
  if (!live.facts || live.facts.voice.audience !== audience) return { audience, snapshot: null };
  const { voice } = live.facts;
  const age = { freshness: live.freshness, ageMs: live.ageMs };
  if (voice.audience === "guest")
    return { audience: "guest", snapshot: { ...age, count: voice.count, rooms: voice.rooms } };
  // Without a database nobody is named. The site cannot see yet who hid in Discord, by an
  // analytics opt-out or through staff.
  const rooms = await nameOccupants(null, voice.rooms);
  return { audience: "member", snapshot: { ...age, rooms } };
}
