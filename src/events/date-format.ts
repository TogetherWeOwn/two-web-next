/** Full card wall time shared by Hono and Kit; ISO on a bad zone. */
export const fmt = (d: Date, tz: string): string => {
  try {
    return new Intl.DateTimeFormat("en-GB", {
      dateStyle: "full",
      timeStyle: "short",
      timeZone: tz,
    }).format(d);
  } catch {
    return d.toISOString();
  }
};

export function instantIso(instant: Date): string {
  return Number.isFinite(instant.getTime()) ? instant.toISOString() : "";
}

export function formatDetailWhen(instant: Date, timezone: string): string {
  return instantIso(instant) ? formatEventWhen(instant, timezone) : "Time unavailable";
}

export function formatEventWhen(instant: Date, timezone: string): string {
  try {
    return new Intl.DateTimeFormat("en-GB", {
      weekday: "long",
      day: "numeric",
      month: "long",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      timeZone: timezone,
      timeZoneName: "longOffset",
    }).format(instant);
  } catch {
    return instant.toISOString();
  }
}

export function formatElapsedDuration(milliseconds: number): string | null {
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) return null;
  const minutes = Math.floor(milliseconds / 60_000);
  if (minutes === 0) return "Less than a minute";
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  return [
    hours ? `${hours} ${hours === 1 ? "hour" : "hours"}` : "",
    remainder ? `${remainder} ${remainder === 1 ? "minute" : "minutes"}` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

function calendarDate(year: number, monthIndex: number, day: number): Date {
  const date = new Date(0);
  date.setUTCFullYear(year, monthIndex, day);
  return date;
}

export function isValidZone(zone: string | null | undefined): boolean {
  if (!zone) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

export function effectiveZone(zone: string | null | undefined): string {
  return zone && isValidZone(zone) ? zone : "UTC";
}

function partsIn(
  instant: Date,
  zone: string,
  opts: Intl.DateTimeFormatOptions,
): Map<string, string> {
  const z = effectiveZone(zone);
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: z, ...opts }).formatToParts(instant);
  return new Map(parts.filter((p) => p.type !== "literal").map((p) => [p.type, p.value]));
}

export function wallDateIso(instant: Date, zone: string): string {
  const p = partsIn(instant, zone, {
    era: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const year = Number(p.get("year"));
  const isoYear = p.get("era") === "BC" ? 1 - year : year;
  return calendarDate(isoYear, Number(p.get("month")) - 1, Number(p.get("day")))
    .toISOString()
    .split("T")[0]!;
}

export function wallTimeHm(instant: Date, zone: string): string {
  const p = partsIn(instant, zone, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  return `${p.get("hour")}:${p.get("minute")}`;
}

export function wallMonth(instant: Date, zone: string): string {
  return wallDateIso(instant, zone).slice(0, -3);
}

export function cardDayLabel(instant: Date, zone: string): string {
  const p = partsIn(instant, zone, { weekday: "short", day: "numeric", month: "short" });
  return `${p.get("weekday")} ${p.get("day")} ${p.get("month")}`;
}

export function cardTimeLabel(instant: Date, zone: string): string {
  return `${cardDayLabel(instant, zone)}, ${wallTimeHm(instant, zone)}`;
}

export function calendarZone(timezones: Iterable<string | null | undefined>): string {
  const counts = new Map<string, number>();
  for (const tz of timezones) {
    if (tz && isValidZone(tz)) counts.set(tz, (counts.get(tz) ?? 0) + 1);
  }
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
  return top ? top[0] : "UTC";
}

export function currentCalendarMonth(now: Date): string {
  return wallMonth(now, "UTC");
}

export function wallDayStart(iso: string): number {
  return new Date(`${iso}T00:00:00Z`).getTime();
}

function dayKey(iso: string): number | null {
  const m = /^([+-]?)(\d{4,6})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return null;
  const key = Number(m[2]) * 10000 + Number(m[3]) * 100 + Number(m[4]);
  return m[1] === "-" ? -key : key;
}

export function canonicalIntervalDays(
  startsAt: Date,
  endsAt: Date,
  zone: string,
  gridFirst: string,
  gridLast: string,
): string[] {
  const first = wallDateIso(startsAt, zone);
  const gridLo = dayKey(gridFirst);
  const gridHi = dayKey(gridLast);
  if (gridLo === null || gridHi === null) return [];
  if (!(endsAt.getTime() > startsAt.getTime())) {
    const key = dayKey(first);
    return key !== null && key >= gridLo && key <= gridHi ? [first] : [];
  }
  const last = wallDateIso(new Date(endsAt.getTime() - 1), zone);
  const firstKey = dayKey(first) ?? gridLo;
  const lastKey = dayKey(last) ?? gridHi;
  const lo = firstKey >= gridLo ? first : gridFirst;
  const hi = lastKey <= gridHi ? last : gridLast;
  if (dayKey(lo)! > dayKey(hi)!) return [];
  const start = wallDayStart(lo);
  const end = wallDayStart(hi);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return [];
  const days: string[] = [];
  for (let t = start; t <= end && days.length < 42; t += 86_400_000) {
    days.push(wallDateIso(new Date(t), "UTC"));
  }
  return days;
}

export function calendarDayLongLabel(dayIso: string): string {
  const t = wallDayStart(dayIso);
  if (!Number.isFinite(t)) return dayIso;
  return new Intl.DateTimeFormat("en-GB", {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(t));
}
