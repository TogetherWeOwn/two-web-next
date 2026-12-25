// The built site on made-up members, with its own web database and a stand-in bot database.
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import assert from "node:assert/strict";
import AxeBuilder from "@axe-core/playwright";
import { chromium } from "playwright";
import postgres from "postgres";
import { createPostgresSessionStore } from "../src/sessions.ts";
import { cookieFor, env, MEMBER, MODERATOR, OUTSIDER } from "../test/helpers/member-data.ts";
const P = "postgres://agent_test@agent-testdb:5432/", WEB = P + "two_web_next_tog3", BOT = P + "two_web_next_tog4";
const web = postgres(WEB, { max: 1, onnotice() {} }), bot = postgres(BOT, { max: 1, onnotice() {} });
const out = "/tmp/walk2"; mkdirSync(out, { recursive: true });
const GUILD = "326474832151838730", origin = "http://localhost:8787", id = (n) => String(900000000000009000n + BigInt(n));
await web`truncate users, profiles, web_sessions cascade`;
const people = [["Ada", 1, 1], ["Bram", 2, 2], ["Cleo", 3, 40], ...["Rowan", "Tamsin", "Avery"].map((n, i) => [n, 4 + i, i * 2]), ...Array.from({ length: 24 }, (_, i) => [`Player ${String(i + 1).padStart(2, "0")}`, 10 + i, 30 + i])];
for (const [username, n, days] of people) await web`insert into users (id, username, member, created_at) values (${id(n)}, ${username}, true, now() - ${days + " days"}::interval)`;
await web`insert into users (id, username, member, created_at) values (${MEMBER.userId}, 'Quinn', true, now() - interval '3 days') on conflict do nothing`;
await web`insert into profiles (user_id, games, leaderboard_opt_out) values (${id(2)}, '[]', true), (${id(4)}, '["Valheim","Rocket League"]', false)`;
await bot`drop schema if exists web_v1 cascade`; await bot`create schema web_v1`;
await bot`create table web_v1.leaderboard_visibility (guild_id text, support_hides_confirmed boolean)`;
await bot`create table web_v1.leaderboard_hidden_members (member_id text)`;
await bot`insert into web_v1.leaderboard_visibility values (${GUILD}, true)`;
const vars = { APP_URL: origin, SESSION_SECRET: env.SESSION_SECRET, DATABASE_URL: WEB, BOT_DATABASE_URL: BOT, DISCORD_GUILD_ID: GUILD, DEALS_HUB_ENABLED: "true", DISCORD_CLIENT_ID: "fixture", DISCORD_INVITE_URL: "https://discord.gg/fixture" };
const server = spawn("npx", ["wrangler", "dev", "--config", "wrangler.local.jsonc", "--local", "--port", "8787", ...Object.entries(vars).flatMap(([k, v]) => ["--var", `${k}:${v}`])], { stdio: ["ignore", "pipe", "pipe"], detached: true, env: { ...process.env, CI: "true", WRANGLER_SEND_METRICS: "false" } });
let log = ""; for (const s of [server.stdout, server.stderr]) s.on("data", (d) => (log += d));
const sessions = createPostgresSessionStore(web), ok = (t) => console.log("PASS", t);
try {
  for (let i = 0; i < 120 && !(await fetch(origin + "/robots.txt").then((r) => r.ok, () => false)); i++) await new Promise((r) => setTimeout(r, 500));
  const get = async (path, actor) => { const r = await fetch(origin + path, { redirect: "manual", headers: { accept: "text/html", ...(actor && { cookie: await cookieFor(sessions, actor) }) } }); return { status: r.status, to: r.headers.get("location"), html: await r.text() }; };
  const logged = async () => (await web`select subject_user_ids from member_data_access_logs where route = 'members.directory'`).flatMap((r) => r.subject_user_ids);

  const fails = [], check = (t, v, note = "") => { console.log(v ? "PASS" : "FAIL", t, note); if (!v) fails.push(t); };
  await web`insert into users (id, username, member, created_at) values (${id(60)}, '𝓕𝓪𝓷𝓬𝔂', true, now() - interval '50 days'), (${id(61)}, 'Kael™', true, now() - interval '50 days'), (${id(62)}, '𝓕𝓪𝓷𝓬𝔂 two', true, now() - interval '50 days'), (${id(63)}, '𝓕𝓪𝓷𝓬𝔂 three', true, now() - interval '50 days') on conflict do nothing`;
  await web`insert into profiles (user_id, leaderboard_opt_out) values (${id(62)}, true) on conflict do nothing`;
  await bot`insert into web_v1.leaderboard_hidden_members values (${id(63)})`;
  const last = async () => (await web`select subject_user_ids from member_data_access_logs where route = 'members.directory' order by id desc limit 1`)[0]?.subject_user_ids ?? [];
  const count = async () => Number((await web`select count(*) from member_data_access_logs where route = 'members.directory'`)[0].count);
  const shown = (html) => new Set([...html.matchAll(/href="\/members\/(\d+)"/g)].map((m) => m[1]).filter((x) => x !== MEMBER.userId));
  for (const [q, name] of [["𝓕𝓪𝓷𝓬𝔂", "𝓕𝓪𝓷𝓬𝔂"], ["fancy", "𝓕𝓪𝓷𝓬𝔂"], ["Kael™", "Kael™"], ["kael", "Kael™"], ["player 03", "Player 03"]]) {
    const r = await get(`/members?${new URLSearchParams({ q })}`, MEMBER), ids = shown(r.html);
    check(`search ${q}`, r.status === 200 && r.html.includes(`>${name}<`) && ids.size === 1, `${r.status}, ${ids.size} found`);
  }
  for (const path of ["/members", "/members?page=2"]) {
    const r = await get(path, MEMBER), ids = shown(r.html), log = await last();
    check(`log ${path}`, log.length === ids.size && log.every((x) => ids.has(x)), `${ids.size} others shown, ${log.length} logged`);
  }
  for (const [who, actor, status] of [["guest"], ["non-member", OUTSIDER], ["member", MEMBER]]) {
    const n = await count(), r = await get("/%6dembers", actor), plain = await get("/members", actor), m = await count();
    const list = (h) => [...h.matchAll(/href="\/members\/(\d+)"/g)].map((x) => x[1]).join();
    check(`/%6dembers as ${who} answers as /members`, r.status === plain.status && r.to === plain.to && list(r.html) === list(plain.html), `${r.status} ${r.to ?? ""}, ${list(r.html).split(",").filter(Boolean).length} links, ${m - n} log rows for the two reads`);
  }
  for (const path of ["/%6dembers/", "/members/"]) { const r = await get(path, MEMBER); check(`${path} is a 404`, r.status === 404, String(r.status)); }
  const wide = { ...MODERATOR, username: "W".repeat(32) }, short = { ...MODERATOR, username: "Quinn" };
  await web`insert into users (id, username, member, created_at) values (${MODERATOR.userId}, ${wide.username}, true, now() - interval '40 days') on conflict do nothing`;
  const browser = await chromium.launch();
  for (const actor of [wide, short]) {
    const context = await browser.newContext(); const [name, value] = (await cookieFor(sessions, actor)).split(/=(.*)/s);
    await context.addCookies([{ name, value, domain: "localhost", path: "/", secure: true, httpOnly: true, sameSite: "Lax" }]);
    const page = await context.newPage(), over = {}; let links = "";
    await page.setViewportSize({ width: 981, height: 700 });
    await page.goto(origin + "/members", { waitUntil: "load" });
    links = (await page.locator(".ember-nav a").allTextContents()).join(" ");
    for (const width of [320, 390, 768, 980, 981, 990, 1000, 1010, 1024, 1032, 1040, 1100, 1280, 1440]) {
      await page.setViewportSize({ width, height: 700 });
      const [px, box] = await page.evaluate(() => [document.documentElement.scrollWidth - innerWidth, document.querySelector(".ember-who").getBoundingClientRect().width]);
      if (px > 0) over[width] = px;
      if (actor === wide && [981, 1024, 1280].includes(width)) { console.log(`  ${width}px name pill ${Math.round(box)}px`); await page.screenshot({ path: `${out}/header-${width}${process.env.TAG ?? ""}.png`, clip: { x: 0, y: 0, width, height: 70 } }); }
    }
    check(`no sideways scroll, ${actor.username.length}-character name`, Object.keys(over).length === 0, `${links} ${JSON.stringify(over)}`);
    await context.close();
  }
  await browser.close(); console.log(fails.length ? `${fails.length} failed` : "all passed"); if (fails.length) process.exitCode = 1;
} catch (e) { console.log("FAIL", e.message.slice(0, 600)); console.log(log.slice(-1500)); process.exitCode = 1; }
finally { try { process.kill(-server.pid); } catch {} await web.end(); await bot.end(); }
