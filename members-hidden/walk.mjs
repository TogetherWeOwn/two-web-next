// The built site on made-up members, with its own web database and a stand-in bot database.
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import assert from "node:assert/strict";
import AxeBuilder from "@axe-core/playwright";
import { chromium } from "playwright";
import postgres from "postgres";
import { createPostgresSessionStore } from "../src/sessions.ts";
import { cookieFor, env, MEMBER, OUTSIDER } from "../test/helpers/member-data.ts";
const P = "postgres://agent_test@agent-testdb:5432/", WEB = P + "two_web_next_tog3", BOT = P + "two_web_next_tog4";
const web = postgres(WEB, { max: 1, onnotice() {} }), bot = postgres(BOT, { max: 1, onnotice() {} });
const out = "/tmp/walk"; mkdirSync(out, { recursive: true });
const GUILD = "326474832151838730", origin = "http://localhost:8787", id = (n) => String(900000000000009000n + BigInt(n));
await web`truncate users, profiles, web_sessions cascade`;
const people = [["Ada", 1, 1], ["Bram", 2, 2], ["Cleo", 3, 40], ...["Rowan", "Tamsin", "Avery"].map((n, i) => [n, 4 + i, i * 2]), ...Array.from({ length: 24 }, (_, i) => [`Player ${String(i + 1).padStart(2, "0")}`, 10 + i, 30 + i])];
for (const [username, n, days] of people) await web`insert into users (id, username, member, created_at) values (${id(n)}, ${username}, true, now() - ${days + " days"}::interval)`;
await web`insert into users (id, username, member, created_at) values (${MEMBER.userId}, 'Quinn', true, now() - interval '3 days') on conflict do nothing`;
await web`insert into profiles (user_id, games, leaderboard_opt_out) values (${id(2)}, '[]', true), (${id(4)}, '["Valheim","Rocket League"]', false)`;
await bot`drop schema if exists web_v1 cascade`; await bot`create schema web_v1`;
await bot`create table web_v1.leaderboard_visibility (guild_id text, support_hides_confirmed boolean)`;
await bot`create table web_v1.leaderboard_hidden_members (member_id text)`;
await bot`insert into web_v1.leaderboard_visibility values (${GUILD}, false)`;
const vars = { APP_URL: origin, SESSION_SECRET: env.SESSION_SECRET, DATABASE_URL: WEB, BOT_DATABASE_URL: BOT, DISCORD_GUILD_ID: GUILD, DISCORD_CLIENT_ID: "fixture", DISCORD_INVITE_URL: "https://discord.gg/fixture" };
const server = spawn("npx", ["wrangler", "dev", "--config", "wrangler.local.jsonc", "--local", "--port", "8787", ...Object.entries(vars).flatMap(([k, v]) => ["--var", `${k}:${v}`])], { stdio: ["ignore", "pipe", "pipe"], detached: true, env: { ...process.env, CI: "true", WRANGLER_SEND_METRICS: "false" } });
let log = ""; for (const s of [server.stdout, server.stderr]) s.on("data", (d) => (log += d));
const sessions = createPostgresSessionStore(web), ok = (t) => console.log("PASS", t);
try {
  for (let i = 0; i < 120 && !(await fetch(origin + "/robots.txt").then((r) => r.ok, () => false)); i++) await new Promise((r) => setTimeout(r, 500));
  const get = async (path, actor) => { const r = await fetch(origin + path, { redirect: "manual", headers: { accept: "text/html", ...(actor && { cookie: await cookieFor(sessions, actor) }) } }); return { status: r.status, to: r.headers.get("location"), html: await r.text() }; };
  const logged = async () => (await web`select subject_user_ids from member_data_access_logs where route = 'members.directory'`).flatMap((r) => r.subject_user_ids);
  let r = await get("/members", MEMBER); assert.equal(r.status, 503); assert(!/Ada|Rowan|Player/.test(r.html)); assert.deepEqual(await logged(), []); ok("staff have not confirmed: 503, no names, nothing logged");
  await bot`update web_v1.leaderboard_visibility set support_hides_confirmed = true`;
  r = await get("/members", MEMBER); assert.equal(r.status, 200); assert(r.html.includes("Ada") && r.html.includes("Cleo") && !r.html.includes("Bram")); ok("nobody hidden in Discord yet: Ada and Cleo are listed, Bram (hidden on the website) is not");
  const mark = (await logged()).length;
  await bot`insert into web_v1.leaderboard_hidden_members values (${id(1)}), (${id(3)})`;
  for (const q of ["", "?page=2", "?q=ada", "?q=cleo", "?q=a"]) { r = await get("/members" + q, MEMBER); assert.equal(r.status, 200); for (const t of ["Ada", "Cleo", "Bram", id(1), id(2), id(3)]) assert(!r.html.includes(t), `${q} names ${t}`); }
  const after = (await logged()).slice(mark); assert(after.length > 20 && ![1, 2, 3].some((n) => after.includes(id(n)))); ok(`hidden in Discord: Ada and Cleo are on no page, in no search, and not among ${after.length} logged reads`);
  r = await get("/members?q=a"); assert.equal(r.status, 302); assert.equal(r.to, "/auth/discord"); r = await get("/members", OUTSIDER); assert.equal(r.status, 403); assert(!r.html.includes("Rowan")); r = await get("/members/", MEMBER); assert.equal(r.status, 404); ok("guest goes to sign-in, non-member gets 403, /members/ stays 404");
  const browser = await chromium.launch(); 
  for (const width of [1440, 390]) {
    const context = await browser.newContext({ viewport: { width, height: 900 } }); const [name, value] = (await cookieFor(sessions, MEMBER)).split(/=(.*)/s);
    await context.addCookies([{ name, value, domain: "localhost", path: "/", secure: true, httpOnly: true, sameSite: "Lax" }]);
    const page = await context.newPage(), errors = []; page.on("pageerror", (e) => errors.push(e.message)); page.on("response", (x) => x.status() >= 400 && errors.push(`${x.status()} ${x.url()}`));
    await page.goto(origin + "/members", { waitUntil: "load" }); await page.screenshot({ path: `${out}/members-${width}.png`, fullPage: true });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, "sideways scroll"); assert.deepEqual(errors, []);
    const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze(); assert.deepEqual(axe.violations.map((v) => v.id), []);
    assert.equal(await page.locator(".ember-tag", { hasText: "You" }).first().isVisible(), true);
    await page.getByRole("link", { name: "Next page" }).click(); await page.waitForURL(/page=2/);
    await page.getByLabel("Find a member by name").fill("ada"); await page.getByRole("button", { name: "Search" }).click(); await page.waitForURL(/q=ada/); assert(await page.getByText("Nobody here has that name.").isVisible());
    ok(`${width}px: no sideways scroll, no failed requests, no accessibility faults, paging and search work`); await context.close();
  }
  await browser.close();
} catch (e) { console.log("FAIL", e.message.slice(0, 600)); console.log(log.slice(-1500)); process.exitCode = 1; }
finally { try { process.kill(-server.pid); } catch {} await web.end(); await bot.end(); }
