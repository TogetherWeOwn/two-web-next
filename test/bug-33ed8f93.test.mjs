import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { defaultTreeAdapter as tree, serializeOuter } from "parse5";
import { beforeAll, expect, it } from "vitest";
import { events, rsvps } from "../src/db/admin-schema";
import { createMemorySessionStore } from "../src/sessions";
import {
  attribute,
  document as parse,
  elements,
  visibleText,
} from "./helpers/event-ongoing-acceptance";
import { cookieFor, env, EVENT_KEY, MODERATOR, seed } from "./helpers/member-data";
import { createMemberDataFixture } from "./helpers/member-data-db";
import app from "./helpers/site-app";

const url = new URL(`/e/${EVENT_KEY}`, env.APP_URL);
const full = "1 of 2 going · Full";

// Expose the rendered HTML to the two shipped scripts without a browser.
function page(html) {
  const root = parse(html);
  function select(parent, selector) {
    const match = /^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(selector);
    if (!match) return [];
    const [, name, value] = match;
    return elements(parent, (el) =>
      value === undefined ? attribute(el, name) !== undefined : attribute(el, name) === value,
    ).map(wrap);
  }
  function wrap(node) {
    return {
      node,
      dataset: {
        eventKey: attribute(node, "data-event-key"),
        live: attribute(node, "data-live"),
        liveRev: attribute(node, "data-live-rev"),
        liveGoing: attribute(node, "data-live-going"),
      },
      isConnected: true,
      isEqualNode: (other) => serializeOuter(node) === serializeOuter(other.node),
      getAttribute: (name) => attribute(node, name) ?? null,
      setAttribute(name, value) {
        node.attrs = node.attrs.filter((attr) => attr.name !== name);
        node.attrs.push({ name, value });
      },
      set hidden(value) {
        node.attrs = node.attrs.filter((attr) => attr.name !== "hidden");
        if (value) this.setAttribute("hidden", "");
      },
      set textContent(value) {
        node.childNodes = [];
        tree.insertText(node, value);
      },
      remove: () => tree.detachNode(node),
      querySelector: (selector) => select(node, selector)[0] ?? null,
    };
  }
  return Object.assign(new EventTarget(), {
    importNode: (node) => node,
    querySelector: (selector) => select(root, selector)[0] ?? null,
    querySelectorAll: (selector) => select(root, selector),
    badge: () => visibleText(select(root, '[data-testid="event-going-count"]')[0].node),
  });
}

async function guestRefresh(initialCapacity, initialText) {
  const fixture = await createMemberDataFixture(process.env.DATABASE_URL);
  try {
    const { db } = fixture;
    await seed(db);
    const [event] = await db
      .update(events)
      .set({ capacity: initialCapacity, location: "Hall" })
      .returning();
    // The second seat belongs to a going RSVP with no corresponding user.
    await db
      .insert(rsvps)
      .values({ eventId: event.id, userId: "100000000000000106", status: "going" });

    let rev = "before";
    const hub = {
      read: async () => ({ rev, eventsRev: rev, facts: null }),
      async siteChanged() {
        rev = "after";
      },
    };
    const bindings = {
      ...env,
      ADMIN_DB: db,
      SESSION_STORE: createMemorySessionStore(),
      LIVE_HUB: { getByName: () => hub },
    };
    const initial = await app.request(url, {}, bindings);
    expect(initial.status).toBe(200);
    const html = await initial.text();
    const document = page(html);
    expect(document.badge()).toBe(initialText);
    const socket = new EventTarget();
    const refreshed = new Promise((resolve) =>
      document.addEventListener("going-count-refreshed", resolve),
    );
    let freshPage;
    const context = {
      document,
      CustomEvent,
      URL,
      location: url,
      window: new EventTarget(),
      WebSocket: class {
        constructor() {
          return socket;
        }
      },
      DOMParser: class {
        parseFromString(html) {
          freshPage = page(html);
          return freshPage;
        }
      },
      fetch: (href, init) => app.request(href, init, bindings),
      performance: { now: () => 0 },
      setTimeout() {},
      clearTimeout() {},
      setInterval() {},
      AbortSignal,
    };
    for (const script of ["/islands/going-count.js", "/islands/live.js"]) {
      expect(html).toContain(script);
      runInNewContext(readFileSync(`public${script}`, "utf8"), context);
    }

    const saved = await app.request(
      `/events/${EVENT_KEY}`,
      {
        method: "PATCH",
        headers: {
          cookie: await cookieFor(bindings.SESSION_STORE, MODERATOR),
          origin: env.APP_URL,
          "content-type": "application/json",
        },
        body: JSON.stringify({ capacity: 2 }),
      },
      bindings,
    );
    expect(saved.status).toBe(200);
    expect(rev).toBe("after");
    socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ rev }) }));
    await refreshed;
    expect(freshPage.badge()).toBe(full);
    expect(document.badge()).toContain("1 of 2 going");
    return document.badge();
  } finally {
    await fixture.dispose();
  }
}

// Keep request, refresh and fixture failures outside the expected failure.
let capped, unlimited;
beforeAll(async () => {
  capped = await guestRefresh(3, "1 of 3 going · 1 of 3 spots left");
  unlimited = await guestRefresh(null, "1 going");
});

it.skipIf(!process.env.DATABASE_URL)(
  "guests see Full when a moderator lowers an existing cap to the occupied seats",
  () => {
    expect(capped).toBe(full);
  },
);

it.skipIf(!process.env.DATABASE_URL)(
  "bug 33ed8f93: guests see Full when a moderator caps an unlimited event at the occupied seats",
  () => {
    expect(unlimited).toBe(full);
  },
);
