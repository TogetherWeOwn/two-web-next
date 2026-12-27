import { decodeRouteParameter, decodeRoutePath } from "../http/path";

export const EVENT_CALENDAR_ROUTE = "/events/:file{.+\\.ics}";

// Keep the literal mount and suffix, and require one segment. A line break
// in the decoded segment fails the .+ calendar pattern and goes to the detail JSON route.
const singleCalendarPath = /^\/events\/([^/\r\n\u2028\u2029]+)\.ics$/;
const legacyCalendarPath = /^\/events\/(.+)\.ics$/;

export const isSingleEventCalendarPath = (path: string): boolean => singleCalendarPath.test(path);

export const KIT_EVENT_CALENDAR_ROUTE = {
  method: "GET",
  path: EVENT_CALENDAR_ROUTE,
  enabled: true,
  reads: "public",
  dynamic: {
    id: "/events/[key].ics",
    encoding: "literal",
    literalReason: "Encoded and multi-segment calendar reads dispatch through legacySuffix.",
    matches: (raw: string, decoded: string) =>
      singleCalendarPath.test(raw) && singleCalendarPath.test(decoded),
  },
} as const;

export function kitEventCalendarKey(request: Request): string | undefined {
  // Match Hono's router decode followed by req.param(), including %25 and
  // escaped slashes. Kit params have already passed through its own decoder.
  const key = singleCalendarPath.exec(decodeRoutePath(new URL(request.url).pathname))?.[1];
  return key === undefined ? undefined : decodeRouteParameter(key);
}

export function kitLegacyEventCalendarKey(
  request: Request,
  raw: string,
  decoded: string | null,
): string | undefined {
  if (decoded !== null && KIT_EVENT_CALENDAR_ROUTE.dynamic.matches(raw, decoded)) return;
  const key = legacyCalendarPath.exec(decodeRoutePath(new URL(request.url).pathname))?.[1];
  return key === undefined ? undefined : decodeRouteParameter(key);
}
