import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { transitionEvent } from "../src/admin/store";
import { events } from "../src/db/admin-schema";
import { createMemorySessionStore } from "../src/sessions";
import { timeFromNowIds as ids } from "./fixtures/event-time-from-now";
import { useEventReadFixture } from "./helpers/event-read-fixture";
import { cookieFor, env, EVENT_KEY, MODERATOR } from "./helpers/member-data";
import {
  attribute,
  document,
  tag,
  testId,
  text,
} from "./helpers/schedule-search-context-acceptance";
import app from "./helpers/site-app";

const beforeStart = new Date("2030-01-10T19:00:00Z");
const startsAt = new Date("2030-01-10T20:00:00Z");
const script = "/islands/event-time-from-now.js";
const shipped = readFileSync(`public${script}`, "utf8");

function clickTimes(page) {
  vi.setSystemTime(beforeStart);
  expect(tag(page, "script").map((node) => attribute(node, "src"))).toContain(script);
  const [button] = testId(page, ids.button);
  const root = button.parentNode;
  const [result] = testId(root, ids.status);
  expect(attribute(button, "disabled")).toBeUndefined();
  expect(attribute(result, "role")).toBe("status");

  // Use every data attribute sent by the page, including any future status flag.
  root.dataset = Object.fromEntries(
    root.attrs
      .filter(({ name }) => name.startsWith("data-"))
      .map(({ name, value }) => [
        name.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()),
        value,
      ]),
  );
  root.parentElement = root.parentNode;
  root.querySelector = (selector) => {
    if (selector === "button") return button;
    if (selector === "[role='status']") return result;
    return null;
  };
  button.addEventListener = (type, handler) => {
    button[type] = handler;
  };
  result.append = () => {}; // Ignore the localized "Checked at" timestamp.
  new Function("document", shipped)({
    querySelectorAll: (selector) =>
      attribute(root, selector.slice(1, -1)) === undefined ? [] : [root],
    createElement: () => ({}),
  });
  expect(button.hidden).toBe(false);
  expect(root.parentElement.hidden).toBe(false);
  return [beforeStart, startsAt].map((now) => {
    vi.setSystemTime(now);
    button.click();
    expect(result.textContent).toBeTruthy();
    return result.textContent;
  });
}

let published;
let cancelled;
useEventReadFixture(async ({ db }) => {
  vi.useFakeTimers({ toFake: ["Date"], now: beforeStart });
  try {
    await db.insert(events).values({
      eventKey: EVENT_KEY,
      title: "Chess night",
      location: "Club room",
      startsAt,
      endsAt: new Date("2030-01-10T22:00:00Z"),
      status: "draft",
    });
    const sessions = createMemorySessionStore();
    const headers = { cookie: await cookieFor(sessions, MODERATOR) };
    const bindings = { ...env, ADMIN_DB: db, SESSION_STORE: sessions };
    const get = async (path) => {
      const response = await app.request(path, { headers }, bindings);
      expect(response.status).toBe(200);
      return document(await response.text());
    };
    const [link] = testId(await get("/admin/events"), "review-event");
    const review = attribute(link, "href");
    const actor = { id: MODERATOR.userId, username: MODERATOR.username };
    await transitionEvent(db, actor, EVENT_KEY, "published");
    const publishedPage = await get(review);
    expect(text(testId(publishedPage, "event-review")[0])).toContain("already published");
    await transitionEvent(db, actor, EVENT_KEY, "cancelled");
    const cancelledPage = await get(review);
    expect(text(testId(cancelledPage, "event-review")[0])).toContain("This event is cancelled.");

    published = clickTimes(publishedPage);
    cancelled = clickTimes(cancelledPage);
  } finally {
    vi.useRealTimers();
  }
});

it("shows a countdown and then underway when a moderator checks a published event", () => {
  expect(published).toEqual([
    "Starts in 1 hour. Ends in 3 hours.",
    "Underway now. Ends in 2 hours.",
  ]);
});

it("bug 142c8268: Show time from now reports cancellation before and at the scheduled start", () => {
  expect(cancelled).toEqual([
    expect.stringMatching(/cancelled/i),
    expect.stringMatching(/cancelled/i),
  ]);
  expect(cancelled.join(" ")).not.toMatch(/(?:starts?|ends?) in \d|underway/i);
});
