import { MOUNT_ATTR } from "./contracts-shared";

export const EVENTS_JSON_URL = "/events.json";

export const GOING_COUNT_ISLAND = "going-count";
export const GOING_COUNT_TESTID = "event-going-count";
export const SPOTS_LEFT_TESTID = "event-spots-left";
export const SCHEDULE_AVAILABILITY_TESTID = "event-schedule-availability";
export const EVENT_ONGOING_TESTID = "event-ongoing";
export const EXISTING_RESPONSES_TESTID = "event-existing-responses";
export const GOING_COUNT_STALE_TESTID = "event-going-count-stale";
export const GOING_COUNT_RETRY_TESTID = "event-going-count-retry";
export const GOING_UPDATED_EVENT = "going-count-updated";

export type GoingViewerState = "going" | "waitlisted" | "none" | "other";

export interface GoingCountState {
  going: number;
  occupancy?: number;
  capacity: number | null;
  showSpotsLeft: boolean;
  refreshSeat?: boolean;
  liveGuestCount?: boolean;
  signedUp?: boolean;
  announcement: GoingViewerState | null;
}

export function goingAnnouncementText(a: GoingViewerState | null): string {
  switch (a) {
    case "going":
      return "You're going.";
    case "waitlisted":
      return "You're on the waitlist.";
    case "none":
      return "RSVP removed.";
    default:
      return "";
  }
}

export function listedSignUpCountText(count: number): string {
  return `${count} listed sign-up${count === 1 ? "" : "s"}`;
}

export function goingCountText(going: number, capacity: number | null): string {
  return capacity !== null ? `${going} of ${capacity} going` : `${going} going`;
}

export function existingResponsesText(responses: number): string {
  return `${responses} existing ${responses === 1 ? "response" : "responses"}`;
}

export function spotsLeftText(going: number, capacity: number): string {
  const left = Math.max(0, capacity - going);
  return left <= 0 ? "Full" : `${left} of ${capacity} spots left`;
}

export function renderGoingCount(eventKey: string, s: GoingCountState): string {
  const announcement = s.signedUp ? "" : goingAnnouncementText(s.announcement);
  const safeKey = eventKey.replace(/"/g, "&quot;");
  const occupancy = s.occupancy ?? s.going;
  const availability = s.capacity !== null ? spotsLeftText(occupancy, s.capacity) : "";
  const hidden = availability ? "" : " hidden";
  const target = `<span data-testid="${SPOTS_LEFT_TESTID}" data-spots${s.refreshSeat ? hidden : ""}>${availability}</span>`;
  let spots = "";
  if (!s.signedUp) {
    if (s.refreshSeat) spots = target;
    else if (s.showSpotsLeft && s.liveGuestCount)
      spots = `<span data-availability${hidden}> · ${target}</span>`;
    else if (s.showSpotsLeft && availability) spots = ` · ${target}`;
  }
  return (
    `<span role="status" data-testid="${GOING_COUNT_TESTID}" ` +
    `${MOUNT_ATTR}="${GOING_COUNT_ISLAND}" data-event-key="${safeKey}" data-capacity="${s.capacity ?? ""}"` +
    `${s.signedUp ? " data-signed-up" : s.refreshSeat ? ' data-seat-refresh="initial"' : ""}>` +
    `<span class="sr-only" data-announcement>${announcement}${announcement ? " " : ""}</span>` +
    `<span data-count>${s.signedUp ? listedSignUpCountText(s.going) : goingCountText(s.going, s.capacity)}</span>${spots}</span>`
  );
}

export const GOING_COUNT_READ_DEADLINE_MS = 5_000;

export interface GoingRefreshRequest {
  method: "GET";
  url: string;
  eventKey: string;
}

export function goingRefreshRequest(eventKey: string): GoingRefreshRequest {
  return {
    method: "GET",
    url: `${EVENTS_JSON_URL}?event_key=${encodeURIComponent(eventKey)}`,
    eventKey,
  };
}

export interface EventJsonRow {
  event_key: string;
  going_count: number;
  going_occupancy?: number;
}

export function applyGoingRefresh(rows: EventJsonRow[], eventKey: string): number | null {
  const row = rows.find((r) => r.event_key === eventKey);
  return row ? row.going_count : null;
}

export function applyGoingOccupancyRefresh(rows: EventJsonRow[], eventKey: string): number | null {
  const row = rows.find((r) => r.event_key === eventKey);
  if (!row) return null;
  return row.going_occupancy ?? row.going_count;
}

export function shouldRefreshGoing(detailKey: string, islandKey: string): boolean {
  return detailKey === islandKey;
}
