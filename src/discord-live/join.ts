import type { PublicWidgetSnapshot } from "../discord-widget";
import type { LiveReading } from "./hub";

/**
 * The live feed in the shape of Discord's public widget, which the join page
 * falls back to. Null when the feed is off, down or does not know who is online.
 */
export function liveWidget(
  live: LiveReading | null,
): { widgetSnapshot: PublicWidgetSnapshot; widgetStale: boolean } | null {
  if (!live?.facts || live.facts.voice.audience !== "guest") return null;
  const { counts, voice } = live.facts;
  if (counts.online === null) return null;
  return {
    widgetSnapshot: {
      name: "Together We Own",
      presenceCount: counts.online,
      inviteUrl: null,
      channels: voice.rooms.map((name, position) => ({ id: String(position), name, position })),
    },
    widgetStale: live.freshness === "frozen",
  };
}
