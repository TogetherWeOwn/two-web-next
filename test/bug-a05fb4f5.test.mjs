import { beforeAll, expect, it } from "vitest";
import { siteApp } from "./helpers/site-app";

const requestId = "0123456789abcdef";
const feedError = {
  error: {
    code: "unavailable",
    message: "Events temporarily unavailable",
    request_id: requestId,
    next: "Retry the read shortly.",
  },
};

async function calendarError(db) {
  const response = await siteApp.request(
    "/events.ics",
    { headers: { accept: "application/json", "cf-ray": requestId } },
    { APP_URL: "https://next.example.test", DB: db },
  );
  expect(response.status).toBe(503);
  expect(response.headers.get("content-type")).toContain("application/json");
  expect(response.headers.get("x-request-id")).toBe(requestId);
  expect(response.headers.get("retry-after")).toBe("60");
  return response.json();
}

let missing;
let refused;

beforeAll(async () => {
  missing = await calendarError();
  refused = await calendarError({
    connectionString: "postgres://outage_fixture@127.0.0.1:1/outage_fixture",
  });
});

it("returns the calendar feed error to JSON callers when no database is configured", () => {
  expect(missing).toEqual(feedError);
});

it("bug a05fb4f5: calendar clients get the JSON feed error and retry advice during a database outage", () => {
  expect(refused).toEqual(feedError);
});
