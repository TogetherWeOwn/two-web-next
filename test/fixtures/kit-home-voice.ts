import type { VoiceView } from "../../src/discord-live/view";

export type HomeVoiceState = "guest" | "member" | "quiet" | "absent" | "belowFloor" | "frozen";
export const allowedRoom = "Co-op Lounge";

/** What `voiceView` returns in each state. `test/discord-live.test.ts` covers how it gets there. */
export function homeVoiceFixture(state: HomeVoiceState): VoiceView {
  const age = { ageMs: 12_000, freshness: "fresh" as const };
  if (state === "absent") return { audience: "guest", snapshot: null };
  if (state === "guest" || state === "belowFloor") {
    const count = state === "guest" ? 5 : null;
    return { audience: "guest", snapshot: { ...age, count, rooms: [allowedRoom] } };
  }
  const room = {
    channelId: "100000000000001",
    name: allowedRoom,
    occupiedSince: null,
    seats: 8,
    count: state === "quiet" ? 0 : 3,
    occupants: state === "quiet" ? [] : [{ name: "Mika" }],
  };
  return {
    audience: "member",
    snapshot: {
      ...age,
      ...(state === "frozen" && { ageMs: 185_000, freshness: "frozen" as const }),
      rooms: [room],
    },
  };
}
