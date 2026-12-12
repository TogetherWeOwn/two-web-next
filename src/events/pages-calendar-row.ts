import { transientEventKey } from "../islands/contracts";
import type { DiscordTransient } from "../islands/contracts";
import { isOngoing } from "./ongoing";
import type { PublicEvent } from "./reads";

export type CalRow = PublicEvent | DiscordTransient;
export const isTransient = (e: CalRow): e is DiscordTransient => "discordId" in e;

export type ScheduleAvailabilityState =
  | "past"
  | "paused"
  | "full"
  | "open"
  | "uncapped"
  | "transient";
export interface ScheduleAvailability {
  state: ScheduleAvailabilityState;
  text: string;
  ongoing: boolean;
}
export function rowAvailability(
  e: CalRow,
  now?: Date | null,
  pastContext = false,
): ScheduleAvailability | null {
  if (isTransient(e)) {
    const ongoing =
      e.status === "active" &&
      !pastContext &&
      now != null &&
      Number.isFinite(now.getTime()) &&
      (e.endsAt === null || now.getTime() < e.endsAt.getTime());
    return { state: "transient", text: "Discord-managed", ongoing };
  }
  if (e.status === "draft" || e.status === "cancelled") return null;
  const ended =
    pastContext || e.status === "past" || (now != null && e.endsAt.getTime() <= now.getTime());
  if (ended) return { state: "past", text: "Ended", ongoing: false };
  const ongoing = now != null && isOngoing(e, now);
  return seatAvailability(e, ongoing);
}

export function seatAvailability(
  e: { rsvpOpen?: boolean; capacity: number | null; goingOccupancy?: number; goingCount: number },
  ongoing = false,
): ScheduleAvailability {
  if (e.rsvpOpen === false) return { state: "paused", text: "RSVPs paused", ongoing };
  if (e.capacity === null) return { state: "uncapped", text: "No seat limit", ongoing };
  const remaining = Math.max(0, e.capacity - (e.goingOccupancy ?? e.goingCount));
  if (remaining <= 0) return { state: "full", text: "Full", ongoing };
  return {
    state: "open",
    text: remaining === 1 ? "1 seat left" : `${remaining} seats left`,
    ongoing,
  };
}
export const rowKey = (e: CalRow): string =>
  isTransient(e) ? transientEventKey(e.discordId) : e.eventKey;
export const rowZone = (e: CalRow, fallback: string): string =>
  isTransient(e) ? fallback : e.timezone;
export const rowTitle = (e: CalRow): string => e.title;
export const rowLocation = (e: CalRow): string | null => e.location;
