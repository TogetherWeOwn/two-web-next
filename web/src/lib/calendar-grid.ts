import type { CalendarDay, CalendarState } from "../../../src/islands/contracts";

export interface CalendarGridEntry {
  key: string;
  title: string;
  startsAt: Date;
  zone: string;
  cancelled: boolean;
  ongoing: boolean;
  availability: string | null;
}

export interface CalendarGridProps {
  state: CalendarState;
  weeks: CalendarDay<CalendarGridEntry>[][];
  zone: string;
  now: Date;
}
