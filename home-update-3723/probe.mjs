// Reads the painted letters of the home page's Discord update back in visual order.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect } from "@playwright/test";
import postgres from "postgres";
import { createPostgresSessionStore } from "../src/sessions.ts";
import { botFeed, feedRequest, GUILD, KEY } from "../test/fixtures/discord-live.ts";
import { createMemberDataFixture } from "../test/helpers/member-data-db.ts";
import { cookieFor, env, MEMBER, seed } from "../test/helpers/member-data.ts";
import { driveOfflineWorker } from "../.agents/skills/verify-two-web/offline-worker.mjs";

const [output] = process.argv.slice(2);
const WIDTHS = [320, 344, 360, 390, 480, 600, 768, 820, 821, 1024, 1440];
const UPDATE = { visitor: ".hero .freshness", member: ".hero .strap" };
const rows = [];

/** Runs in the page. */
function readUpdate(selector) {
  const el = document.querySelector(selector);
  const page = {
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
  if (!el) return { ...page, found: false };
  const letters = [];
  const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let node = walk.nextNode(); node; node = walk.nextNode())
    for (let i = 0; i < node.length; i++) {
      const range = document.createRange();
      range.setStart(node, i);
      range.setEnd(node, i + 1);
      const box = range.getBoundingClientRect();
      if (box.width) letters.push({ char: node.data[i], left: box.left, right: box.right, mid: (box.top + box.bottom) / 2, height: box.height });
    }
  const lines = [];
  for (const letter of [...letters].sort((a, b) => a.mid - b.mid || a.left - b.left)) {
    const line = lines.at(-1);
    if (line && letter.mid - line[0].mid < letter.height / 4) line.push(letter);
    else lines.push([letter]);
  }
  const text = lines.map((line) => {
    line.sort((a, b) => a.left - b.left);
    return line.map((l, i) => (i && l.left - line[i - 1].right > 2 && l.char.trim() && line[i - 1].char.trim() ? ` ${l.char}` : l.char)).join("").replace(/\s+/g, " ").trim();
  });
  const bare = (value) => value.replace(/\s+/g, "");
  const dotNode = el.querySelector("[aria-hidden]");
  const dotStyle = dotNode ? getComputedStyle(dotNode) : getComputedStyle(el, "::before");
  const box = el.getBoundingClientRect();
  const firstLeft = Math.min(...letters.map((l) => l.left));
  return {
    ...page,
    found: true,
    lines: text,
    sentence: el.textContent.replace(/\s+/g, " ").trim(),
    inOrder: bare(text.join("")) === bare(el.textContent),
    spill: Math.max(0, Math.max(...letters.map((l) => l.right)) - Math.min(innerWidth, box.right)),
    dot: { width: dotStyle.width, height: dotStyle.height, colour: dotStyle.backgroundColor, radius: dotStyle.borderRadius, textStartsAfter: Math.round((firstLeft - box.left) * 10) / 10 },
    height: Math.round(box.height * 10) / 10,
  };
}

async function measure(page, who, state, widths = WIDTHS) {
  for (const width of widths) {
    await page.setViewportSize({ width, height: width < 821 ? 844 : 900 });
    await page.evaluate(() => document.fonts.ready.then(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))));
    const reading = await page.evaluate(readUpdate, UPDATE[who]);
    rows.push({ who, state, width, ...reading });
    console.log(`${who} | ${state} | ${width} | ${reading.found ? `${reading.inOrder ? "in order" : "OUT OF ORDER"} | ${reading.lines.join(" / ")}` : "no update shown"} | overflow ${reading.overflow} spill ${reading.spill ?? "-"} | dot ${JSON.stringify(reading.dot ?? null)}`);
  }
  await page.setViewportSize({ width: 320, height: 844 });
}

const database = await createMemberDataFixture(process.env.DATABASE_URL);
const url = new URL(process.env.DATABASE_URL);
url.searchParams.set("search_path", database.schemaName);
const client = postgres(url.href, { max: 1 });
let ran = false;
try {
  await seed(database.db);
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
    expected: (problem) => /ERR_(CONNECTION|INTERNET|EMPTY)|discord(app)?\.com/.test(problem),
    async drive({ origin, open, capture }) {
      if (ran) return; // The helper repeats at a second width. One pass covers every width here.
      ran = true;
      const viewport = { width: 320, height: 844 };
      const post = async () => {
        const answer = await fetch(feedRequest(botFeed({ guild_id: GUILD, seq: Date.now() }), { origin }));
        assert.equal(answer.status, 204, "The hub took the bot's post");
      };
      const visitor = await (await open({ viewport })).newPage();
      const signedIn = await open({ viewport });
      const [name, value] = (await cookieFor(sessions, MEMBER)).split(/=(.*)/s);
      await signedIn.addCookies([{ name, value, domain: "127.0.0.1", path: "/", secure: true, httpOnly: true }]);
      const member = await signedIn.newPage();
      const loads = [];
      visitor.on("framenavigated", (frame) => loads.push(frame.url()));
      const pages = { visitor, member };
      const each = async (act) => { for (const [who, page] of Object.entries(pages)) await act(who, page); };
      const crop = async (who, page, state) => {
        await capture(page, `${who}-${state}`);
        const target = page.locator(UPDATE[who]).first();
        if (await target.count()) await target.screenshot({ path: join(output, `320-${who}-${state}-line.png`) });
      };

      await each(async (_who, page) => { await page.goto("/"); });
      await expect(visitor.getByText("Voice numbers are not available right now.")).toBeVisible();
      await each(async (who, page) => { await measure(page, who, "missing"); await crop(who, page, "missing"); });

      await post();
      const posted = performance.now();
      await each(async (who, page) => {
        await expect(page.locator(UPDATE[who])).toContainText("Updated");
        await measure(page, who, "fresh");
        await crop(who, page, "fresh");
      });
      const ages = [];
      for (let i = 0; i < 3; i++) { ages.push(await visitor.locator("[data-live-age-text]").first().textContent()); await delay(1_500); }
      console.log("visitor age ticks", ages.join(" -> "));
      assert.equal(new Set(ages).size, 3, "The age keeps counting");

      await delay(Math.max(0, 45_000 - (performance.now() - posted)));
      await each(async (who, page) => { await measure(page, who, "45 s"); await crop(who, page, "45s"); });

      await expect(visitor.locator(UPDATE.visitor)).toContainText("Last synced", { timeout: 100_000 });
      await expect(member.locator(UPDATE.member)).toContainText("Last synced", { timeout: 20_000 });
      console.log("stale after", Math.round((performance.now() - posted) / 1000), "s without a post");
      await each(async (who, page) => { await measure(page, who, "stale"); await crop(who, page, "stale"); });

      const first = await (await open({ viewport, javaScriptEnabled: false })).newPage();
      await first.goto("/");
      const served = await first.locator(UPDATE.visitor).textContent();
      console.log("visitor opens the page while stale, no script:", JSON.stringify(served.replace(/\s+/g, " ").trim()));

      await expect(visitor.locator("[data-live-age-text]").first()).toHaveText("3 min", { timeout: 70_000 });
      await each((who, page) => measure(page, who, "stale 3 min", [320]));

      await post();
      await each(async (who, page) => {
        await expect(page.locator(UPDATE[who])).toContainText("Updated");
        await measure(page, who, "fresh again", [320]);
      });
      assert.deepEqual(loads, [`${origin}/`], "The visitor's page never reloaded");
    },
  });
  await writeFile(join(output, "readings.json"), JSON.stringify(rows, null, 1));
} finally {
  await client.end();
  await database.dispose();
}
const wrong = rows.filter((row) => row.found && !row.inOrder);
const spilled = rows.filter((row) => row.overflow > 0 || row.spill > 0.5);
for (const who of ["visitor", "member"])
  console.log(`RESULT ${who}: ${wrong.filter((r) => r.who === who).length} of ${rows.filter((r) => r.who === who && r.found).length} readings out of order`);
console.log("RESULT overflow:", spilled.length);
process.exitCode = wrong.length || spilled.length ? 1 : 0;
