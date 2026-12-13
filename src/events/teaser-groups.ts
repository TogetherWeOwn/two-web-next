import { wallDateIso, wallDayStart } from "./date-format";

export type TeaserGroupKey = "tonight" | "this-week" | "later";

export interface TeaserRowInput {
  startsAt: Date;
  timezone: string;
}

export interface TeaserGroup<Row extends TeaserRowInput> {
  key: TeaserGroupKey;
  label: string;
  events: Row[];
}

const GROUP_ORDER: { key: TeaserGroupKey; label: string }[] = [
  { key: "tonight", label: "Tonight" },
  { key: "this-week", label: "This week" },
  { key: "later", label: "Later" },
];

const MS_PER_DAY = 86_400_000;

function wallDayNumber(instant: Date, zone: string): number {
  return wallDayStart(wallDateIso(instant, zone)) / MS_PER_DAY;
}

function bucketFor(dayDiff: number): TeaserGroupKey {
  if (dayDiff <= 0) return "tonight";
  if (dayDiff <= 7) return "this-week";
  return "later";
}

export function groupTeaserEvents<Row extends TeaserRowInput>(
  rows: readonly Row[],
  now: Date,
): TeaserGroup<Row>[] {
  const buckets: Record<TeaserGroupKey, Row[]> = {
    tonight: [],
    "this-week": [],
    later: [],
  };
  for (const row of rows) {
    const zone = row.timezone;
    const diff = wallDayNumber(row.startsAt, zone) - wallDayNumber(now, zone);
    buckets[bucketFor(diff)].push(row);
  }
  return GROUP_ORDER.filter(({ key }) => buckets[key].length > 0).map(({ key, label }) => ({
    key,
    label,
    events: buckets[key],
  }));
}
