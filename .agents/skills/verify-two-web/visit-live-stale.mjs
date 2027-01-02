#!/usr/bin/env -S node --import tsx
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { expect } from "@playwright/test";
import { eq } from "drizzle-orm";
import postgres from "postgres";
import { events } from "../../../src/db/admin-schema.ts";
import { profiles, users } from "../../../src/db/schema.ts";
import { createPostgresSessionStore } from "../../../src/sessions.ts";
import { GUILD, KEY } from "../../../test/fixtures/discord-live.ts";
import { createMemberDataFixture } from "../../../test/helpers/member-data-db.ts";
import { env, EVENT_KEY, MEMBER, seed } from "../../../test/helpers/member-data.ts";
import { createBotHideDatabase, signIn, startBot } from "./live-fixture.mjs";
import { driveOfflineWorker } from "./offline-worker.mjs";

const { positionals, values: flags } = parseArgs({
  allowPositionals: true,
  options: { frozen: { type: "boolean", default: false } },
});
const [output] = positionals;
assert.ok(output, "Usage: visit-live-stale.mjs [--frozen] NEW_DIRECTORY");
assert.ok(process.env.DATABASE_URL, "Set DATABASE_URL to a disposable test database");

const CANCELLED = "01J00000000000000000000016";
const DRAFTED = "01J00000000000000000000017";
const [ANA, BO, CY, DI] = ["ana", "bo", "cy", "di"].map((name, index) => ({
  id: `90000000000000040${index}`,
  username: `synth-${name}`,
  avatar: `${name}`.padEnd(8, `${index}`),
}));
const FACE = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">
  <path fill="#7a2bd1" d="M0 0h24v24H0z"/><circle cx="12" cy="12" r="6" fill="#fff"/></svg>`;
/** The slowest way out: 30 seconds until the page asks again, then a request that hangs for 10. */
const LIMIT_MS = 42_000;
const WATCH_MS = 45_000;

/** Whoever is left on the open page, in text, attributes, pictures or the accessibility tree. */
async function stillNamed(page, people) {
  const html = await page.content();
  const spoken = await page.locator("body").ariaSnapshot();
  return people.filter(({ id, username, avatar }) =>
    [id, username, avatar].some((part) => html.includes(part) || spoken.includes(part)),
  );
}

/** How each avatar in the page's voice rooms is drawn. An avatar without a size is not seen. */
const drawnAvatars = (page) =>
  page.locator("[data-live-names] .directory-avatar").evaluateAll((avatars) =>
    avatars.map((avatar) => {
      const { width, height } = avatar.getBoundingClientRect();
      return { width, height, picture: avatar.querySelector("img")?.naturalWidth > 0 };
    }),
  );
const AVATAR = { width: 24, height: 24, picture: true };

const late = [];
/** How long each open page keeps naming someone it no longer may. */
async function timeNames(title, cases) {
  const started = performance.now();
  const rows = await Promise.all(
    cases.map(async ({ name, page, gone, count }) => {
      const before = page.reads;
      let seconds = null;
      while (performance.now() - started < WATCH_MS) {
        if ((await stillNamed(page.tab, gone)).length === 0) {
          seconds = (performance.now() - started) / 1000;
          break;
        }
        await delay(100);
      }
      const counted = (await page.tab.getByText(count, { exact: true }).count()) > 0;
      return { name, seconds, counted, reads: page.reads - before };
    }),
  );
  for (const { name, seconds, counted, reads } of rows) {
    const left = seconds === null ? "STAYED" : `gone after ${seconds.toFixed(1)} s`;
    const line = `${title} | ${name} | ${left} | count ${counted ? "kept" : "LOST"} | ${reads} reads`;
    console.log(line);
    if (seconds === null || seconds * 1000 > LIMIT_MS || !counted) late.push(line);
  }
}

const database = await createMemberDataFixture(process.env.DATABASE_URL);
const { db } = database;
const url = new URL(process.env.DATABASE_URL);
url.searchParams.set("search_path", database.schemaName);
const client = postgres(url.href, { max: 1 });
let addresses = 0;
let botDatabase;
try {
  botDatabase = await createBotHideDatabase(process.env.DATABASE_URL, GUILD);
  await seed(db);
  await db.insert(users).values([ANA, BO, CY, DI]);
  await db.insert(profiles).values([ANA, BO, CY, DI].map(({ id }) => ({ userId: id })));
  await db.insert(events).values(
    [CANCELLED, DRAFTED].map((eventKey) => ({
      eventKey,
      title: "Synthetic Raid",
      status: "published",
      startsAt: new Date("2099-11-05T20:00:00Z"),
      endsAt: new Date("2099-11-05T22:00:00Z"),
    })),
  );
  const setStatus = (key, status) =>
    db.update(events).set({ status }).where(eq(events.eventKey, key));
  /** Saved like the site saves it, but no open page is told. */
  const hideUnannounced = (person, leaderboardOptOut = true) =>
    db.update(profiles).set({ leaderboardOptOut }).where(eq(profiles.userId, person.id));
  const sessions = createPostgresSessionStore(client);

  await driveOfflineWorker({
    output,
    entry: "ci/preview-worker.mjs",
    durableObjects: { LIVE_HUB: { className: "LiveHub", useSQLite: true } },
    bindings: {
      DATABASE_URL: url.href,
      BOT_DATABASE_URL: botDatabase.url,
      SESSION_SECRET: env.SESSION_SECRET,
      DISCORD_GUILD_ID: GUILD,
      DISCORD_INVITE_URL: env.DISCORD_INVITE_URL,
      BOT_KEY_ID: KEY.id,
      BOT_SHARED_SECRET: KEY.secret,
    },
    expected: (problem) =>
      /ERR_(CONNECTION|INTERNET|EMPTY)|discord(app)?\.com|^(403|410|503) /.test(problem),
    async drive({ origin, open: openFrom, capture, restart }) {
      const bot = startBot(origin);
      /** An open page of the signed-in member. `fault` breaks only its background updates. */
      async function openPage(path, fault) {
        const open = () =>
          openFrom({ extraHTTPHeaders: { "CF-Connecting-IP": `192.0.2.${++addresses}` } });
        const tab = await signIn(open, sessions, MEMBER);
        const page = { tab, reads: 0, fault: undefined, failWith: fault };
        await tab.route("**/*", (route) => {
          if (route.request().headers()["x-two-island"] !== "live") return route.fallback();
          page.reads += 1;
          if (page.fault === "503") return route.fulfill({ status: 503, body: "" });
          // Left unanswered, so the page gives up by itself.
          if (page.fault === "no answer") return;
          return route.fallback();
        });
        // Discord cannot be reached here, so one drawing stands in for every picture.
        await tab.route("https://cdn.discordapp.com/avatars/**", (route) =>
          route.fulfill({ contentType: "image/svg+xml", body: FACE }),
        );
        await tab.goto(path);
        return page;
      }
      const setFault = async (page, on) => {
        page.fault = on ? page.failWith : undefined;
        if (page.failWith === "offline") await page.tab.context().setOffline(on);
      };
      try {
        await restart();
        for (const key of [CANCELLED, DRAFTED]) await setStatus(key, "published");
        for (const person of [ANA, BO, CY, DI]) await hideUnannounced(person, false);
        await bot.change((picture) => {
          const [room] = picture.voice.rooms;
          const inVoice = [
            [EVENT_KEY, [ANA, BO]],
            [CANCELLED, [CY]],
            [DRAFTED, [DI]],
          ];
          picture.voice.rooms = inVoice.map(([event_key, people], index) => ({
            ...room,
            channel_id: `2${index}`,
            name: `Raid ${index + 1}`,
            event_key,
            member_ids: people.map(({ id }) => id),
          }));
          picture.voice.total_in_voice = 4;
          picture.hidden_ids = [];
        });

        if (flags.frozen) {
          const [home, event, brokenHome, brokenEvent] = await Promise.all([
            openPage("/"),
            openPage(`/e/${EVENT_KEY}`),
            openPage("/", "503"),
            openPage(`/e/${EVENT_KEY}`, "503"),
          ]);
          const pages = [home, event, brokenHome, brokenEvent];
          for (const { tab } of pages) await expect(tab.locator("body")).toContainText(BO.username);
          await bot.connect(false);
          const silentAt = performance.now();
          for (const page of pages) await setFault(page, true);
          await hideUnannounced(ANA);
          await timeNames("Bot silent, then a hide on the site", [
            { name: "homepage", page: home, gone: [ANA], count: "2 people" },
            { name: "event page", page: event, gone: [ANA], count: "2 people" },
            { name: "homepage, 503", page: brokenHome, gone: [ANA, BO], count: "2 people" },
            { name: "event page, 503", page: brokenEvent, gone: [ANA, BO], count: "2 people" },
          ]);
          for (const page of pages) await setFault(page, false);
          await delay(110_000 - (performance.now() - silentAt));
          await expect(home.tab.locator("body")).toContainText(BO.username);
          await timeNames("Picture frozen after 120 s, watched from 110 s", [
            { name: "homepage", page: home, gone: [ANA, BO], count: "2 people" },
            { name: "event page", page: event, gone: [ANA, BO], count: "2 people" },
            {
              name: "homepage, 503 before",
              page: brokenHome,
              gone: [ANA, BO],
              count: "2 people",
            },
            {
              name: "event page, 503 before",
              page: brokenEvent,
              gone: [ANA, BO],
              count: "2 people",
            },
          ]);
          for (const { tab } of pages)
            await expect(tab.locator("body")).toContainText("Last synced");
          await capture(home.tab, "home-frozen");
          await capture(event.tab, "event-frozen");
          const frozenReads = pages.map(({ reads }) => reads);
          await delay(35_000);
          console.log(
            "Reads in 35 s of frozen data",
            pages.map(({ reads }, i) => reads - frozenReads[i]),
          );
          await bot.connect(true);
          for (const { tab } of pages) {
            await expect(tab.locator("body")).toContainText(BO.username, { timeout: 15_000 });
            assert.deepEqual(await stillNamed(tab, [ANA]), []);
          }
          assert.deepEqual(late, []);
          return;
        }

        const pages = Object.fromEntries(
          await Promise.all(
            ["/", `/e/${EVENT_KEY}`].flatMap((path) =>
              [undefined, "503", "offline", "no answer"].map(async (fault) => {
                const page = await openPage(path, fault);
                await expect(page.tab.locator("body")).toContainText(ANA.username);
                const name = path === "/" ? "homepage" : "event page";
                return [fault ? `${name}, ${fault}` : name, page];
              }),
            ),
          ),
        );
        const cancelled = await openPage(`/e/${CANCELLED}`);
        const drafted = await openPage(`/e/${DRAFTED}`);
        await expect(cancelled.tab.locator("body")).toContainText(CY.username);
        await expect(drafted.tab.locator("body")).toContainText(DI.username);
        const guest = await (await openFrom()).newPage();
        let guestReads = 0;
        guest.on("request", (r) => (guestReads += r.headers()["x-two-island"] === "live" ? 1 : 0));
        await guest.goto("/");
        // The homepage shows every room, and the event page only its own.
        const named = { homepage: [ANA, BO, CY, DI], "event page": [ANA, BO] };
        for (const [name, people] of Object.entries(named)) {
          const { tab } = pages[name];
          await tab.getByText("2 people", { exact: true }).scrollIntoViewIfNeeded();
          await expect.poll(() => drawnAvatars(tab), name).toEqual(people.map(() => AVATAR));
        }
        await capture(pages["event page"].tab, "event-names");

        // The person behind the change is on every page. Each page breaks in its own way.
        for (const page of Object.values(pages)) await setFault(page, true);
        await setStatus(CANCELLED, "cancelled");
        await setStatus(DRAFTED, "draft");
        await bot.change((picture) => picture.hidden_ids.push(ANA.id));
        await timeNames("Hide in Discord", [
          ...Object.entries(pages).map(([name, page]) => ({
            name,
            page,
            gone: page.failWith ? [ANA, BO] : [ANA],
            count: "2 people",
          })),
          { name: "event page, cancelled (410)", page: cancelled, gone: [CY], count: "1 person" },
          { name: "event page, draft (403)", page: drafted, gone: [DI], count: "1 person" },
        ]);
        await capture(pages["homepage, 503"].tab, "home-503");
        await capture(cancelled.tab, "event-410");
        for (const [name, [, ...others]] of Object.entries(named)) {
          const { tab } = pages[name];
          await expect(tab.locator("body")).toContainText(BO.username);
          assert.deepEqual(
            await drawnAvatars(tab),
            others.map(() => AVATAR),
            name,
          );
        }
        await capture(pages["event page"].tab, "event-hidden");

        // Everything works again. One more person hid while the pages could not read.
        for (const page of Object.values(pages)) await setFault(page, false);
        for (const key of [CANCELLED, DRAFTED]) await setStatus(key, "published");
        await bot.change((picture) => {
          picture.hidden_ids.push(CY.id);
          picture.voice.rooms[0].member_ids.push("900000000000000499");
        });
        for (const [name, { tab }] of Object.entries(pages)) {
          await expect(tab.locator("body"), name).toContainText("3 people", { timeout: 40_000 });
          await expect(tab.locator("body"), name).toContainText(BO.username);
          assert.deepEqual(await stillNamed(tab, [ANA, CY]), [], `${name} after recovery`);
        }
        await expect(drafted.tab.locator("body")).toContainText(DI.username, { timeout: 15_000 });
        await delay(8_000);
        assert.deepEqual(await stillNamed(cancelled.tab, [ANA, CY]), []);
        await expect(cancelled.tab.getByText("1 person", { exact: true })).toBeVisible();
        await capture(pages["homepage, 503"].tab, "home-recovered");

        // The hub never hears of this one, and nothing else changes.
        const quietReads = guestReads;
        await hideUnannounced(BO);
        await timeNames(
          "Hide on the site, announcement lost",
          Object.entries(pages).map(([name, page]) => ({
            name: name.replace(/, .*/, (fault) => ` that had been${fault.slice(1)}`),
            page,
            gone: [BO],
            count: "3 people",
          })),
        );
        await expect(pages.homepage.tab.locator("body")).toContainText(DI.username);
        console.log("Visitor's page reads meanwhile", guestReads - quietReads);
        assert.equal(guestReads, quietReads, "A page without names asks nothing extra");
        assert.deepEqual(late, []);
      } finally {
        bot.stop();
      }
    },
  });
} finally {
  await client.end();
  await botDatabase?.dispose();
  await database.dispose();
}
