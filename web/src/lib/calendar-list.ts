import type { CalendarState, OwnRsvpStatus } from "../../../src/islands/contracts";
import type { SearchSegment } from "../../../src/events/search-context";

/**
 * Public presentation data for one calendar list card. Callers project rows
 * (persisted or Discord transient) into this shape, so a new rendered field
 * fails typecheck here instead of widening the page payload. Search spans,
 * availability and the draft/cancelled verdict stay server-side authorities.
 */
interface CalendarCardBase {
  /** Anchor key: the event key, or `discord-<id>` for a transient. */
  key: string;
  title: string;
  titleSegments: SearchSegment[] | null;
  zone: string;
  startsAt: Date;
  endsAt: Date | null;
  location: string | null;
  description: string | null;
  passage: SearchSegment[] | null;
  availability: CalendarCardAvailability | null;
}

export interface CalendarCardAvailability {
  state: "past" | "paused" | "full" | "open" | "uncapped" | "transient";
  text: string;
  ongoing: boolean;
}

export interface CalendarPersistedCard extends CalendarCardBase {
  kind: "event";
  eventKey: string;
  status: "draft" | "published" | "cancelled" | "past";
  game: string | null;
  host: string;
  goingCount: number;
  goingOccupancy: number;
  capacity: number | null;
  /** The member's own answer, or "open" when they can still give one. */
  rsvp?: OwnRsvpStatus | "open";
}

export interface CalendarTransientCard extends CalendarCardBase {
  kind: "discord";
}

export type CalendarListCard = CalendarPersistedCard | CalendarTransientCard;

export interface CalendarViewer {
  member: boolean;
  inviteUrl: string;
  loginReturnTo: string | null;
}

export interface CalendarPastDrawerProps extends CalendarViewer {
  state: CalendarState;
  /** Bounded past cards; persisted rows only, prepared with `isPast` context. */
  past: CalendarPersistedCard[];
  showPast: boolean;
}

export interface CalendarListProps extends CalendarPastDrawerProps {
  upcoming: CalendarListCard[];
  totalPages: number;
  outOfRange: boolean;
}
