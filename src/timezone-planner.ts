export const PLANNER_PATH = "/tools/timezone-planner";
export const PLANNER_MARKDOWN = `${PLANNER_PATH}.md` as const;
export const PLANNER_TITLE = "Squad Timezone Overlap & Discord Timestamp Planner";
export const PLANNER_DESCRIPTION =
  "Find shared evening gaming hours across two to four time zones, copy Discord timestamps, and share your squad’s plan with a single link.";
export const PLANNER_JOIN = "/join?source=seo_tool_timezone";
export const PLANNER_STYLES = "/timezone-planner.css";
export const PLANNER_ISLAND = "/islands/timezone-planner.js";
export const PLANNER_FRESH_SECONDS = 300;
export const PLANNER_VARY =
  "Accept, Authorization, Cookie, Sec-Fetch-Dest, Sec-Fetch-Mode, Sec-GPC";

export const REGIONS = {
  "us-central": { label: "US Central", zone: "America/Chicago" },
  "us-east": { label: "US East", zone: "America/New_York" },
  "us-west": { label: "US West", zone: "America/Los_Angeles" },
  "us-mountain": { label: "US Mountain", zone: "America/Denver" },
  uk: { label: "UK (GMT/BST)", zone: "Europe/London" },
  "eu-central": { label: "Central Europe (CET/CEST)", zone: "Europe/Berlin" },
  india: { label: "India", zone: "Asia/Kolkata" },
  japan: { label: "Japan", zone: "Asia/Tokyo" },
  "au-east": { label: "Australia East", zone: "Australia/Sydney" },
  nz: { label: "New Zealand", zone: "Pacific/Auckland" },
} as const;

type Region = keyof typeof REGIONS;
type Slot = { at: number; label: string; shared: boolean };

export const PLAYER_LIMIT = 4;
export const MIN_DATE = "2000-01-01";
export const MAX_DATE = "2099-12-31";
const HALF_HOUR = 30 * 60 * 1000;
const HOUR = 2 * HALF_HOUR;
const DAY = 24 * HOUR;
const defaultHostDates = dateFormatter(REGIONS["us-central"].zone);

export const DISCORD_FORMATS = [
  { style: "F", label: "Full date and time" },
  { style: "R", label: "Relative time" },
  { style: "t", label: "Short time" },
] as const;
export const OPEN_LOBBY_EXAMPLE = {
  date: "2027-01-09",
  at: Date.UTC(2027, 0, 9, 20),
  regions: ["us-central", "us-east"] satisfies Region[],
  summary: "Saturday, 2:00 PM Central (America/Chicago) · 20:00 UTC · 3:00 PM EST",
};

function isRegion(value: string): value is Region {
  return Object.hasOwn(REGIONS, value);
}

function dateFormatter(timeZone: string) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
}

function calendarDate(formatter: Intl.DateTimeFormat, at: number): string {
  const parts = formatter.formatToParts(at);
  return ["year", "month", "day"]
    .map((type) => parts.find((part) => part.type === type)?.value)
    .join("-");
}

function clockFormatter(timeZone: string, weekday?: "short") {
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday,
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
}

function validDate(date: string | null): date is string {
  if (!date || !/^20\d{2}-\d{2}-\d{2}$/.test(date)) return false;
  const at = Date.parse(date);
  return Number.isFinite(at) && new Date(at).toISOString().startsWith(date);
}

function nextSaturday(formatter: Intl.DateTimeFormat, now: number) {
  const today = Date.parse(calendarDate(formatter, now));
  const daysToSaturday = 6 - new Date(today).getUTCDay();
  return new Date(today + daysToSaturday * DAY).toISOString().slice(0, 10);
}

export function defaultPlannerDate(now: number): string {
  return nextSaturday(defaultHostDates, now);
}

export function plannerBrowserCache(request: Request, plan: SquadPlan, now: number): string {
  if (
    ["authorization", "cookie", "proxy-authorization", "sec-gpc"].some((name) =>
      request.headers.has(name),
    )
  ) {
    return "private, no-store";
  }
  const host = plan.regions[0] ?? "us-central";
  const date = new URL(request.url).searchParams.get("date");
  const forecast = now + PLANNER_FRESH_SECONDS * 1000;
  const dates = host === "us-central" ? defaultHostDates : dateFormatter(REGIONS[host].zone);
  return validDate(date) || plan.date === nextSaturday(dates, forecast)
    ? `private, max-age=${PLANNER_FRESH_SECONDS}`
    : "private, no-store";
}

export function plannerPath({
  regions,
  date,
  at,
}: {
  regions: Region[];
  date: string;
  at: number;
}) {
  const query = new URLSearchParams({ date, at: String(at / 1000) });
  for (const region of regions) query.append("region", region);
  return `${PLANNER_PATH}?${query}`;
}

export function planSquad(query: URLSearchParams, now = Date.now()) {
  const [
    first = "us-central",
    second = first === "us-east" ? "us-central" : "us-east",
    ...optional
  ] = query.getAll("region").slice(0, PLAYER_LIMIT).filter(isRegion);
  const regions = [first, second, ...optional];
  const zone = REGIONS[first].zone;
  const dates = first === "us-central" ? defaultHostDates : dateFormatter(zone);
  const requestedDate = query.get("date");
  const date = validDate(requestedDate) ? requestedDate : nextSaturday(dates, now);
  const midnight = Date.parse(date);
  const clocks = regions.map((region) => clockFormatter(REGIONS[region].zone, "short"));
  const hostClock = clockFormatter(zone, "short");
  const hours = regions.map(
    (region) =>
      new Intl.DateTimeFormat("en-GB", {
        timeZone: REGIONS[region].zone,
        hour: "numeric",
        hourCycle: "h23",
      }),
  );

  const slots: Slot[] = [];
  const windows: { start: number; end: number }[] = [];
  let afternoon: number | undefined;
  // Walk real instants around Player 1’s date. Repeated DST times stay
  // distinct and skipped times never become choices.
  for (let at = midnight - 14 * HOUR; at < midnight + 36 * HOUR; at += HALF_HOUR) {
    if (calendarDate(dates, at) !== date) continue;
    const shared = hours.every((clock) => Number(clock.format(at)) >= 18);
    slots.push({ at, label: hostClock.format(at), shared });
    if (afternoon === undefined && Number(hours[0]?.format(at)) >= 14) afternoon = at;
    if (shared) {
      const last = windows.at(-1);
      if (last?.end === at) last.end += HALF_HOUR;
      else windows.push({ start: at, end: at + HALF_HOUR });
    }
  }

  const requestedAt = query.get("at");
  const at =
    slots.find((slot) => String(slot.at / 1000) === requestedAt)?.at ??
    windows[0]?.start ??
    afternoon ??
    midnight;
  return {
    regions,
    date,
    at,
    slots,
    windows: windows.map(
      ({ start, end }) => `${hostClock.format(start)} – ${hostClock.format(end)}`,
    ),
    localTimes: clocks.map((clock) => clock.format(at)),
    timestamps: DISCORD_FORMATS.map(({ style, label }) => ({
      style,
      label,
      code: `<t:${at / 1000}:${style}>`,
    })),
  };
}

export type SquadPlan = ReturnType<typeof planSquad>;

export function overlapSummary(plan: SquadPlan): string {
  return plan.windows.length
    ? plan.windows.join(" · ")
    : "No shared evening on this date. Pick a start time below to compare local times.";
}
