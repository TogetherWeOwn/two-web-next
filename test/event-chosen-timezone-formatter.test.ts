import { afterEach, describe, expect, it, vi } from "vitest";
import {
  eventRangeInChosenTimezone,
  eventStartInDeviceTimezone,
} from "../assets/event-device-timezone";

function formatRange(start: unknown, end: unknown, zone: unknown) {
  const out = eventRangeInChosenTimezone(start, end, zone);
  expect(typeof out, "formatter must return a string, never throw").toBe("string");
  return out;
}

function expectUnavailable(out: string, zone: string) {
  expect(out).toMatch(
    /unavailable|unable|could not|couldn't|cannot|can't|not supported|unknown|invalid/i,
  );
  expect(out).toMatch(/host|shown above|calendar/i);
  if (zone) expect(out).not.toContain(zone);
  expect(out).not.toMatch(/\d{1,2}:\d{2}/);
  expect(out).not.toMatch(/GMT[+-]\d{2}:\d{2}/);
}

const native = Intl.DateTimeFormat;
afterEach(() => vi.restoreAllMocks());

describe("event chosen timezone range formatter acceptance", () => {
  it("CONTROL: device-only contract still resolves the device zone", () => {
    vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (locales, options) {
      return new native(locales, { timeZone: "America/New_York", ...options });
    } as typeof Intl.DateTimeFormat);
    expect(eventStartInDeviceTimezone("2026-07-15T19:00:00.000Z")).toContain("15:00 GMT-04:00");
  });

  it("London summer range to New York shows both instants with one offset", () => {
    const out = formatRange(
      "2026-07-15T19:00:00.000Z",
      "2026-07-15T21:00:00.000Z",
      "America/New_York",
    );
    expect(out).toContain("America/New_York");
    expect(out).toMatch(/15 July 2026|July 15,? 2026|2026-07-15/);
    expect(out).toMatch(/15:00|3:00\s*pm/i);
    expect(out).toMatch(/17:00|5:00\s*pm/i);
    expect(out).toMatch(/(?:UTC|GMT)\s*[−-]0?4(?::?00)?\b(?![\d:])/);
  });

  it("Tokyo rollover shows the next calendar day for both instants", () => {
    const out = formatRange("2026-07-15T23:30:00.000Z", "2026-07-16T01:30:00.000Z", "Asia/Tokyo");
    expect(out).toContain("Asia/Tokyo");
    expect(out).toMatch(/16 July 2026|July 16,? 2026|2026-07-16/);
    expect(out).toMatch(/08:30|8:30\s*am/i);
    expect(out).toMatch(/10:30|10:30\s*am/i);
    expect(out).toMatch(/(?:UTC|GMT)\s*\+0?9(?::?00)?\b(?![\d:])/);
  });

  it("autumn fold span shows one wall time with two offsets", () => {
    const out = formatRange(
      "2026-11-01T05:30:00.000Z",
      "2026-11-01T06:30:00.000Z",
      "America/New_York",
    );
    expect(out).toContain("America/New_York");
    expect(out).toMatch(/01:30|1:30\s*am/i);
    expect(out).toMatch(/(?:UTC|GMT)\s*[−-]0?4(?::?00)?\b(?![\d:])/);
    expect(out).toMatch(/(?:UTC|GMT)\s*[−-]0?5(?::?00)?\b(?![\d:])/);
  });

  it("spring gap-adjacent span skips the missing hour with two offsets", () => {
    const out = formatRange(
      "2026-03-08T06:30:00.000Z",
      "2026-03-08T07:30:00.000Z",
      "America/New_York",
    );
    expect(out).toContain("America/New_York");
    expect(out).toMatch(/01:30|1:30\s*am/i);
    expect(out).toMatch(/03:30|3:30\s*am/i);
    expect(out).toMatch(/(?:UTC|GMT)\s*[−-]0?5(?::?00)?\b(?![\d:])/);
    expect(out).toMatch(/(?:UTC|GMT)\s*[−-]0?4(?::?00)?\b(?![\d:])/);
  });

  it("Kathmandu quarter-hour offset survives with rollover", () => {
    const out = formatRange(
      "2026-07-15T19:00:00.000Z",
      "2026-07-15T21:00:00.000Z",
      "Asia/Kathmandu",
    );
    expect(out).toMatch(/Asia\/Kat(?:h)?mandu/);
    expect(out).toMatch(/16 July 2026|July 16,? 2026|2026-07-16/);
    expect(out).toMatch(/00:45|12:45\s*am/i);
    expect(out).toMatch(/02:45|2:45\s*am/i);
    expect(out).toMatch(/(?:UTC|GMT)\s*\+0?5:45\b/);
  });

  it("same zone stays explicitly chosen-labelled", () => {
    const out = formatRange(
      "2026-07-15T19:00:00.000Z",
      "2026-07-15T21:00:00.000Z",
      "Europe/London",
    );
    expect(out).toContain("Europe/London");
    expect(out).toMatch(/20:00|8:00\s*pm/i);
    expect(out).toMatch(/22:00|10:00\s*pm/i);
    expect(out).toMatch(/(?:UTC|GMT)\s*\+0?1(?::?00)?\b(?![\d:])/);
  });

  it("different chosen dates across midnight show both dates", () => {
    const out = formatRange(
      "2026-07-16T02:00:00.000Z",
      "2026-07-16T06:00:00.000Z",
      "America/New_York",
    );
    expect(out).toContain("America/New_York");
    expect(out).toMatch(/15 July 2026|July 15,? 2026|2026-07-15/);
    expect(out).toMatch(/16 July 2026|July 16,? 2026|2026-07-16/);
    expect(out).toMatch(/22:00|10:00\s*pm/i);
    expect(out).toMatch(/02:00|2:00\s*am/i);
  });

  const ENDPOINT_CASES = [
    {
      name: "ordinary summer span in New York",
      start: "2026-07-15T19:00:00.000Z",
      end: "2026-07-15T21:00:00.000Z",
      zone: "America/New_York",
      startText: "Wednesday, 15 July 2026 at 15:00 GMT-04:00",
      endText: "Wednesday, 15 July 2026 at 17:00 GMT-04:00",
    },
    {
      name: "Tokyo date rollover",
      start: "2026-07-15T23:30:00.000Z",
      end: "2026-07-16T01:30:00.000Z",
      zone: "Asia/Tokyo",
      startText: "Thursday, 16 July 2026 at 08:30 GMT+09:00",
      endText: "Thursday, 16 July 2026 at 10:30 GMT+09:00",
    },
    {
      name: "autumn fold: same wall time, EDT then EST",
      start: "2026-11-01T05:30:00.000Z",
      end: "2026-11-01T06:30:00.000Z",
      zone: "America/New_York",
      startText: "Sunday, 1 November 2026 at 01:30 GMT-04:00",
      endText: "Sunday, 1 November 2026 at 01:30 GMT-05:00",
    },
    {
      name: "spring gap: EST then EDT",
      start: "2026-03-08T06:30:00.000Z",
      end: "2026-03-08T07:30:00.000Z",
      zone: "America/New_York",
      startText: "Sunday, 8 March 2026 at 01:30 GMT-05:00",
      endText: "Sunday, 8 March 2026 at 03:30 GMT-04:00",
    },
    {
      name: "Kathmandu quarter-hour offset with rollover",
      start: "2026-07-15T19:00:00.000Z",
      end: "2026-07-15T21:00:00.000Z",
      zone: "Asia/Kathmandu",
      startText: "Thursday, 16 July 2026 at 00:45 GMT+05:45",
      endText: "Thursday, 16 July 2026 at 02:45 GMT+05:45",
    },
    {
      name: "chosen dates differ across local midnight",
      start: "2026-07-16T02:00:00.000Z",
      end: "2026-07-16T06:00:00.000Z",
      zone: "America/New_York",
      startText: "Wednesday, 15 July 2026 at 22:00 GMT-04:00",
      endText: "Thursday, 16 July 2026 at 02:00 GMT-04:00",
    },
    {
      name: "same zone as the host",
      start: "2026-07-15T19:00:00.000Z",
      end: "2026-07-15T21:00:00.000Z",
      zone: "Europe/London",
      startText: "Wednesday, 15 July 2026 at 20:00 GMT+01:00",
      endText: "Wednesday, 15 July 2026 at 22:00 GMT+01:00",
    },
  ] as const;

  function splitEndpoints(out: string) {
    const match = /^In ([^:]+): starts (.+); ends (.+)\.$/.exec(out);
    expect(match, `range must read "In <zone>: starts <start>; ends <end>.", got: ${out}`).not.toBe(
      null,
    );
    return { zone: match![1], start: match![2], end: match![3] };
  }

  it.each(ENDPOINT_CASES)("$name binds each labelled endpoint to its own instant", (c) => {
    const out = formatRange(c.start, c.end, c.zone);
    const parts = splitEndpoints(out);
    expect(parts.zone).toBe(c.zone);
    expect(parts.start, "text after 'starts' must describe the start instant").toBe(c.startText);
    expect(parts.end, "text after 'ends' must describe the end instant").toBe(c.endText);
    expect(out).toBe(`In ${c.zone}: starts ${c.startText}; ends ${c.endText}.`);
    expect(out.indexOf("starts")).toBeLessThan(out.indexOf("ends"));
  });

  it("a reversed pair labels the earlier argument as the start, not the earlier instant", () => {
    const out = formatRange(
      "2026-07-15T21:00:00.000Z",
      "2026-07-15T19:00:00.000Z",
      "America/New_York",
    );
    const parts = splitEndpoints(out);
    expect(parts.start).toBe("Wednesday, 15 July 2026 at 17:00 GMT-04:00");
    expect(parts.end).toBe("Wednesday, 15 July 2026 at 15:00 GMT-04:00");
  });

  it.each([
    [" America/New_York ", "America/New_York"],
    ["\tAsia/Tokyo\n", "Asia/Tokyo"],
    ["   Europe/London", "Europe/London"],
    ["Asia/Kathmandu  ", "Asia/Kathmandu"],
  ])("ignores surrounding whitespace in %j", (padded, clean) => {
    const expected = ENDPOINT_CASES.find((c) => c.zone === clean)!;
    const out = formatRange(expected.start, expected.end, padded);
    expect(out).toBe(`In ${clean}: starts ${expected.startText}; ends ${expected.endText}.`);
    expect(out).toBe(formatRange(expected.start, expected.end, clean));
    expect(out).not.toMatch(/: {2}| {2}:|\t|\n/);
  });

  it("surrounding whitespace never rescues an otherwise invalid identifier", () => {
    for (const zone of [" Mars/Olympus_Mons ", "  Not/AZone!!\t", " Europe/../London "]) {
      expectUnavailable(
        formatRange("2026-07-15T19:00:00.000Z", "2026-07-15T21:00:00.000Z", zone),
        "",
      );
    }
  });

  it.each(["   ", "\t\n", " \u00a0 "])(
    "refuses a whitespace-only zone %j without fabricating times",
    (zone) => {
      expectUnavailable(
        formatRange("2026-07-15T19:00:00.000Z", "2026-07-15T21:00:00.000Z", zone),
        "",
      );
    },
  );

  it("refuses internal whitespace inside an identifier", () => {
    const out = formatRange(
      "2026-07-15T19:00:00.000Z",
      "2026-07-15T21:00:00.000Z",
      "America/ New_York",
    );
    expectUnavailable(out, "");
  });

  it("ignores the device zone and formats the explicit chosen zone", () => {
    vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (locales, options) {
      const opts = (options ?? {}) as Intl.DateTimeFormatOptions;
      if (!("timeZone" in opts)) return new native(locales, { timeZone: "Asia/Tokyo", ...opts });
      return new native(locales, opts);
    } as typeof Intl.DateTimeFormat);
    const out = formatRange(
      "2026-07-15T19:00:00.000Z",
      "2026-07-15T21:00:00.000Z",
      "America/New_York",
    );
    expect(out).toContain("America/New_York");
    expect(out).toContain("15:00 GMT-04:00");
    expect(out).not.toContain("Asia/Tokyo");
  });

  it.each(["Not/AZone!!", "Europe/../London", "Mars/Olympus_Mons", "Invalid/Zone", ""])(
    "refuses unusable zone %j without fabricating times",
    (zone) => {
      const out = formatRange("2026-07-15T19:00:00.000Z", "2026-07-15T21:00:00.000Z", zone);
      expectUnavailable(out, zone);
    },
  );

  it("refuses an overlong zone without truncating it into a valid prefix", () => {
    const overlong = `Europe/London${"A".repeat(120)}`;
    expect(overlong.length).toBeGreaterThan(100);
    const out = formatRange("2026-07-15T19:00:00.000Z", "2026-07-15T21:00:00.000Z", overlong);
    expectUnavailable(out, "Europe/London");
    const pure = formatRange(
      "2026-07-15T19:00:00.000Z",
      "2026-07-15T21:00:00.000Z",
      "A".repeat(200),
    );
    expectUnavailable(pure, "");
  });

  it.each([null, undefined, "", 42, {}, true])("refuses malformed zone %j", (zone) => {
    const out = formatRange("2026-07-15T19:00:00.000Z", "2026-07-15T21:00:00.000Z", zone);
    expectUnavailable(out, "");
  });

  it.each([
    ["invalid-start", "2026-07-15T21:00:00.000Z"],
    ["2026-07-15T19:00:00.000Z", "invalid-end"],
    ["", "2026-07-15T21:00:00.000Z"],
    ["2026-07-15T19:00:00.000Z", ""],
    [null, "2026-07-15T21:00:00.000Z"],
    ["2026-07-15T19:00:00.000Z", null],
  ])("refuses invalid instant pair %j / %j", (start, end) => {
    const out = formatRange(start, end, "America/New_York");
    expectUnavailable(out, "America/New_York");
  });

  it("fails closed when the constructor throws", () => {
    vi.spyOn(Intl, "DateTimeFormat").mockImplementation(() => {
      throw new RangeError("Intl unavailable");
    });
    const out = formatRange(
      "2026-07-15T19:00:00.000Z",
      "2026-07-15T21:00:00.000Z",
      "America/New_York",
    );
    expectUnavailable(out, "America/New_York");
  });

  it("fails closed when format throws", () => {
    vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (locales, options) {
      const formatter = new native(locales, options);
      Object.defineProperty(formatter, "format", {
        value: () => {
          throw new Error("format unavailable");
        },
      });
      formatter.formatToParts = () => {
        throw new Error("parts unavailable");
      };
      return formatter;
    } as typeof Intl.DateTimeFormat);
    const out = formatRange(
      "2026-07-15T19:00:00.000Z",
      "2026-07-15T21:00:00.000Z",
      "America/New_York",
    );
    expectUnavailable(out, "America/New_York");
  });

  it("fails closed when formatToParts is unsupported", () => {
    vi.spyOn(native.prototype, "formatToParts").mockImplementation(() => {
      throw new TypeError("unsupported");
    });
    const out = formatRange(
      "2026-07-15T19:00:00.000Z",
      "2026-07-15T21:00:00.000Z",
      "America/New_York",
    );
    expectUnavailable(out, "America/New_York");
  });

  it("fails closed when longOffset is silently ignored", () => {
    vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (locales, options) {
      return new native(locales, {
        ...options,
        timeZone: "America/New_York",
        timeZoneName: "short",
      });
    } as typeof Intl.DateTimeFormat);
    const out = formatRange(
      "2026-07-15T19:00:00.000Z",
      "2026-07-15T21:00:00.000Z",
      "America/New_York",
    );
    expectUnavailable(out, "America/New_York");
  });
});
