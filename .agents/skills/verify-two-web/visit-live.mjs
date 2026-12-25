#!/usr/bin/env -S node --import tsx
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { expect } from "@playwright/test";
import postgres from "postgres";
import {
  PROFILE_MIN_FILL_MS,
  PROFILE_SAVE_TESTID,
} from "../../../src/islands/contracts-member-profile.ts";
import { createPostgresSessionStore } from "../../../src/sessions.ts";
import { botFeed, feedRequest, GUILD, KEY } from "../../../test/fixtures/discord-live.ts";
import { createMemberDataFixture } from "../../../test/helpers/member-data-db.ts";
import {
  cookieFor,
  env,
  EVENT_KEY,
  MEMBER,
  MODERATOR,
  seed,
  SUBJECT,
} from "../../../test/helpers/member-data.ts";
import { driveOfflineWorker } from "./offline-worker.mjs";

const [output] = process.argv.slice(2);
assert.ok(output, "Usage: visit-live.mjs NEW_DIRECTORY");
assert.ok(process.env.DATABASE_URL, "Set DATABASE_URL to a disposable test database");
const DOWN = "Voice numbers are not available right now.";

/** Posts the whole picture after each change, like the real bot, and also every two seconds. */
function startBot(origin) {
  let picture = botFeed({ guild_id: GUILD });
  let connected = true;
  const post = async () => {
    if (!connected) return;
    // The Worker is away during a restart. The next post repairs it.
    await fetch(feedRequest({ ...picture, seq: Date.now() }, { origin })).catch(() => {});
  };
  const heartbeat = setInterval(post, 2_000);
  return {
    async change(edit) {
      picture = structuredClone(picture);
      edit(picture);
      await post();
    },
    connect(value) {
      connected = value;
      return post();
    },
    stop: () => clearInterval(heartbeat),
  };
}

const setVoice = (people) => (picture) => {
  const [room, hidden] = picture.voice.rooms;
  room.member_ids = people;
  hidden.member_ids = [];
  picture.voice.total_in_voice = people.length;
};
const others = ["900000000000000301", "900000000000000302", "900000000000000303"];

async function signIn(open, sessions, actor) {
  const context = await open();
  const [name, value] = (await cookieFor(sessions, actor)).split(/=(.*)/s);
  await context.addCookies([
    { name, value, domain: "127.0.0.1", path: "/", secure: true, httpOnly: true },
  ]);
  return context.newPage();
}

const database = await createMemberDataFixture(process.env.DATABASE_URL);
const url = new URL(process.env.DATABASE_URL);
url.searchParams.set("search_path", database.schemaName);
const client = postgres(url.href, { max: 1 });
// An open event page updates at most every 8 seconds.
const PACED = { timeout: 12_000 };
const delays = {};
let addresses = 0;
try {
  await seed(database.db);
  await client`UPDATE events SET capacity = 10 WHERE event_key = ${EVENT_KEY}`;
  const sessions = createPostgresSessionStore(client);
  await driveOfflineWorker({
    output,
    entry: "ci/preview-worker.mjs",
    durableObjects: { LIVE_HUB: { className: "LiveHub", useSQLite: true } },
    bindings: {
      DATABASE_URL: url.href,
      SESSION_SECRET: env.SESSION_SECRET,
      DISCORD_GUILD_ID: GUILD,
      DISCORD_INVITE_URL: env.DISCORD_INVITE_URL,
      BOT_KEY_ID: KEY.id,
      BOT_SHARED_SECRET: KEY.secret,
    },
    writes: [
      `PUT /events/${EVENT_KEY}/rsvp`,
      `DELETE /events/${EVENT_KEY}/rsvp`,
      `PATCH /members/${SUBJECT.userId}`,
    ],
    // The restart and the offline spell break requests on purpose, and avatars come from Discord.
    expected: (problem) => /ERR_(CONNECTION|INTERNET|EMPTY)|discord(app)?\.com/.test(problem),
    async drive({ origin, open: openFrom, capture, restart }) {
      // Everyone has their own address, because the site limits event reads per address.
      const open = () =>
        openFrom({ extraHTTPHeaders: { "CF-Connecting-IP": `192.0.2.${++addresses}` } });
      /** Do something, then time how long the open page takes to show it. */
      async function measure(name, act, shown) {
        const started = performance.now();
        await act();
        await shown();
        (delays[name] ??= []).push(Math.round(performance.now() - started));
      }
      const bot = startBot(origin);
      try {
        await bot.connect(false);
        // The second width starts without the first one's numbers.
        await restart();
        const guest = await (await open()).newPage();
        const loads = [];
        guest.on("framenavigated", (frame) => loads.push(frame.url()));
        await guest.goto("/");
        await expect(guest.getByText(DOWN)).toBeVisible();
        await capture(guest, "guest-down");

        const hero = guest.locator('[data-live="home-hero"]');
        await measure(
          "bot comes up -> visitor's page",
          () => bot.connect(true),
          () => expect(hero).toContainText("5 of us are in voice right now."),
        );
        await expect(guest.getByText(DOWN)).toHaveCount(0);
        await expect(hero).toContainText("54 members");
        await expect(hero).toContainText("21 online");
        await expect(guest.locator("body")).not.toContainText("Officers");
        await capture(guest, "guest-live");

        const member = await signIn(open, sessions, MEMBER);
        await member.goto("/");
        const rooms = member.locator('[data-live="home-hero"]');
        await expect(rooms).toContainText("Raid 1");
        await expect(rooms).toContainText("3 people");
        const update = member.waitForResponse(
          (response) => response.request().headers()["x-two-island"] === "live",
        );
        await measure(
          "someone joins voice -> member's page",
          () => bot.change(setVoice([SUBJECT.userId, MODERATOR.userId, ...others, "1", "2"])),
          () => expect(rooms).toContainText("7 people"),
        );
        await expect(hero).toContainText("7 of us are in voice right now.");
        // The bot has not said who is hidden, so neither the page nor its update says who they are.
        for (const html of [await (await update).text(), await member.content()])
          for (const person of [SUBJECT, MODERATOR])
            for (const part of [person.username, person.userId])
              assert.ok(!html.includes(part), "Nobody in voice is named");
        await expect(member.locator(".directory-avatar")).toHaveCount(0);
        await capture(member, "member-live");

        // Once the bot can tell who is hidden, it names those with a site profile. MODERATOR has none.
        await bot.change((picture) => (picture.hidden_ids = []));
        await expect(rooms).toContainText(SUBJECT.username);
        await expect(rooms).toContainText("7 people");
        const named = await member.content();
        for (const part of [MODERATOR.username, MODERATOR.userId])
          assert.ok(!named.includes(part), "Nobody without a profile is named");
        const logged =
          await client`SELECT DISTINCT subject_user_ids AS ids FROM member_data_access_logs
          WHERE viewer_discord_id = ${MEMBER.userId} AND route = 'home'`;
        assert.deepEqual(
          logged.map(({ ids }) => ids),
          [[SUBJECT.userId]],
          "The access log lists only who was named",
        );
        await expect(hero).not.toContainText(SUBJECT.username);
        await capture(member, "member-names");
        await measure(
          "someone in voice hides -> member's page",
          () => bot.change((picture) => picture.hidden_ids.push(SUBJECT.userId)),
          () => expect(rooms).not.toContainText(SUBJECT.username),
        );
        await expect(rooms).toContainText("7 people");

        // The bot is not told of a choice made on the site here, so only the save can reach the page.
        await bot.change((picture) => (picture.hidden_ids = []));
        await expect(rooms).toContainText(SUBJECT.username);
        const profile = await signIn(open, sessions, SUBJECT);
        await profile.goto(`/members/${SUBJECT.userId}`);
        await profile.getByRole("checkbox", { name: /Hide me from/ }).check();
        await delay(PROFILE_MIN_FILL_MS);
        await measure(
          "someone in voice hides on the site -> member's page",
          () => profile.getByTestId(PROFILE_SAVE_TESTID).click(),
          () => expect(rooms).not.toContainText(SUBJECT.username),
        );
        await expect(rooms).toContainText("7 people");
        await profile.close();
        await client`UPDATE profiles SET leaderboard_opt_out = false`;

        await measure(
          "Discord event created -> visitor's page",
          () =>
            bot.change((picture) => {
              const start = new Date(Date.now() + 3 * 3600_000).toISOString();
              picture.scheduled_events = [
                {
                  id: "700000000000000001",
                  name: "Synthetic Night",
                  description: "From Discord",
                  status: 1,
                  scheduled_start_time: start,
                  scheduled_end_time: null,
                  entity_metadata: { location: "Raid 1" },
                },
              ];
            }),
          () => expect(guest.locator('[data-live="home-events"]')).toContainText("Synthetic Night"),
        );

        // An event that ends takes its voice rooms, and the names in them, off a page left open.
        const ending = await member.context().newPage();
        await bot.change((picture) => (picture.voice.rooms[0].event_key = EVENT_KEY));
        await ending.goto(`/e/${EVENT_KEY}`);
        const endingRooms = ending.locator('[data-live="event-voice"]');
        await expect(endingRooms).toContainText(SUBJECT.username);
        const moveEvent = (years) =>
          client`UPDATE events SET starts_at = starts_at + ${`${years} years`}::interval,
            ends_at = ends_at + ${`${years} years`}::interval WHERE event_key = ${EVENT_KEY}`;
        await moveEvent(-90);
        await bot.change((picture) => (picture.counts.online = 22));
        await expect(endingRooms).toBeEmpty(PACED);
        await ending.close();
        await moveEvent(90);
        await bot.change((picture) => {
          delete picture.voice.rooms[0].event_key;
          picture.counts.online = 21;
        });

        const eventPage = await signIn(open, sessions, MODERATOR);
        await eventPage.goto(`/e/${EVENT_KEY}`);
        const voice = eventPage.locator('[data-live="event-voice"]');
        await expect(voice).not.toContainText("Raid 1");
        const cookies = await eventPage.context().cookies();
        await measure(
          "event room fills -> event page",
          () => bot.change((picture) => (picture.voice.rooms[0].event_key = EVENT_KEY)),
          () => expect(voice).toContainText("Raid 1"),
        );
        assert.deepEqual(
          await eventPage.context().cookies(),
          cookies,
          "The update kept the sign-in",
        );
        await capture(eventPage, "event-live");

        const visitor = await (await open()).newPage();
        await visitor.goto(`/e/${EVENT_KEY}`);
        const lineup = visitor.getByTestId("event-going-count");
        const roster = visitor.getByTestId("event-roster-guest-nudge");
        /** Both counts on the visitor's page. A warning would add its text to the first one. */
        const visitorSees = async (going) => {
          const counts = `${going} of 10 going · ${10 - going} of 10 spots left`;
          await expect(lineup).toHaveText(counts, PACED);
          await expect(roster).toContainText(`${going} going —`, PACED);
        };
        await visitorSees(1);
        await measure(
          "someone joins voice -> visitor's event page",
          () => bot.change(setVoice([...others, "1", "2", "3", "4", "5"])),
          () => expect(visitor.locator('[data-live="event-voice"]')).toContainText("8 in voice"),
        );
        // Anything the update started has finished by now, and the next change shows at once.
        await delay(8_000);
        await roster.scrollIntoViewIfNeeded();
        await capture(visitor, "visitor-voice");
        await visitorSees(1);

        const rsvp = await member.context().newPage();
        await rsvp.goto(`/e/${EVENT_KEY}`);
        const signedInCount = eventPage.getByTestId("event-going-count");
        await measure(
          "someone RSVPs -> visitor's event page",
          () => rsvp.getByTestId("rsvp-going").click(),
          () => visitorSees(2),
        );
        await capture(visitor, "visitor-rsvp");
        await expect(signedInCount).toContainText("2 of 10 going", PACED);
        await expect(rsvp.getByTestId("event-going-count")).toContainText("2 of 10 going");

        // A page that outlives its sign-in is a visitor's page from the next update on.
        await eventPage.context().clearCookies();
        const reads = [];
        visitor.on("request", (request) => reads.push(request.url()));
        await measure(
          "they withdraw at once -> visitor's event page, which waits its turn",
          () => rsvp.getByTestId("rsvp-withdraw").click(),
          () => visitorSees(1),
        );
        await capture(visitor, "visitor-withdrawal");
        // A rush of changes right after an update is one more update, not one for each.
        for (const people of [6, 7, 8, 9, 10, 11])
          await bot.change(setVoice(Array.from({ length: people }, (_, index) => `${index + 1}`)));
        const panel = visitor.locator('[data-live="event-voice"]');
        await delay(2_000);
        await expect(panel).not.toContainText("11 in voice");
        await expect(panel).toContainText(/Updated [2-8] s ago/);
        await expect(panel).toContainText("11 in voice", PACED);
        await expect(panel).toContainText(/Updated [0-2] s ago/);
        await delay(1_000);
        assert.equal(reads.length, 4, "Two updates, each with the page and the attendee list");
        await expect(signedInCount).toContainText("1 of 10 going", PACED);
        await expect(signedInCount).not.toContainText("could not refresh");

        const join = await (await open()).newPage();
        await join.goto("/join");
        const presence = join.locator('[data-live="join-presence"]');
        await expect(presence).toContainText("21");
        await measure(
          "online count changes -> join page",
          () => bot.change((picture) => (picture.counts.online = 23)),
          () => expect(presence).toContainText("23"),
        );
        await capture(join, "join-live");

        const extra = await join.evaluate(async (path) => {
          const sockets = [];
          const open = () =>
            new Promise((resolve) => {
              const socket = new WebSocket(new URL(path, location.href.replace("http", "ws")));
              socket.onopen = () => resolve(sockets.push(socket));
              socket.onerror = () => resolve(0);
            });
          while (sockets.length < 60 && (await open()));
          for (const socket of sockets) socket.close();
          return sockets.length;
        }, "/api/discord-live/v1");
        assert.equal(extra + 1, 50, "One address holds 50 sockets, with the open join page");

        // The hub's memory and every socket are lost, and the bot posts again on its own.
        await measure(
          "site deploy, then a change -> visitor's page",
          async () => {
            await restart();
            await bot.change(setVoice(others.concat("1", "2", "3")));
          },
          () => expect(hero).toContainText("6 of us are in voice right now.", { timeout: 20_000 }),
        );
        await guest.context().setOffline(true);
        await bot.change(setVoice(others.concat("1", "2")));
        await delay(1_500);
        await expect(hero).toContainText("6 of us are in voice right now.");
        await measure(
          "connection returns -> visitor's page",
          () => guest.context().setOffline(false),
          () => expect(hero).toContainText("5 of us are in voice right now.", { timeout: 20_000 }),
        );
        assert.deepEqual(loads, [`${origin}/`], "The open page never reloaded");

        // Undoing the switch: the open page finds no hub, checks for itself and stays calm.
        const check = visitor.waitForResponse((response) => response.url() === visitor.url(), {
          timeout: 20_000,
        });
        await restart({ durableObjects: undefined });
        assert.equal((await check).status(), 200);
        await delay(1_000);
        await visitorSees(1);
      } finally {
        bot.stop();
      }
    },
  });
} finally {
  for (const [name, values] of Object.entries(delays))
    console.log(`${values.join(" / ")} ms`, name);
  await client.end();
  await database.dispose();
}
