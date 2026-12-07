const RFC_850 =
  /^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-([A-Z][a-z]{2})-(\d{2}) (\d{2}:\d{2}:\d{2}) GMT$/;
const ASCTIME =
  /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun) ([A-Z][a-z]{2}) (\d{2}| [1-9]) (\d{2}:\d{2}:\d{2}) (\d{4})$/;
const IMF_FIXDATE =
  /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/;

/** Parses the three HTTP-date formats defined in RFC 9110, section 5.6.7. */
export function parseHttpDateMs(header: string, now: number): number {
  const canonical = header
    .replace(
      RFC_850,
      (_, weekday: string, day: string, month: string, shortYear: string, time: string) => {
        const latest = new Date(now);
        latest.setUTCFullYear(latest.getUTCFullYear() + 50);
        let year = Math.floor(latest.getUTCFullYear() / 100) * 100 + Number(shortYear);
        // An obsolete two-digit year more than 50 years in the future refers to the past century.
        if (Date.parse(`${day} ${month} ${year} ${time} GMT`) > latest.getTime()) year -= 100;
        return `${weekday.slice(0, 3)}, ${day} ${month} ${year} ${time} GMT`;
      },
    )
    .replace(
      ASCTIME,
      (_, weekday: string, month: string, day: string, time: string, year: string) =>
        `${weekday}, ${day.trim().padStart(2, "0")} ${month} ${year} ${time} GMT`,
    );
  if (!IMF_FIXDATE.test(canonical)) return NaN;
  const date = new Date(canonical);
  // Round-trip rejects normalized invalid dates, including mismatched weekdays.
  return date.toUTCString() === canonical ? date.getTime() : NaN;
}
