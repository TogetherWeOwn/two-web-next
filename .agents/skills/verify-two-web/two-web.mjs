#!/usr/bin/env -S node --import tsx
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { chmod, mkdir, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { chromium } from "@playwright/test";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { bundleCutoverAdapter } from "../../../ci/kit-cutover-adapter.mjs";
import { unusedPort } from "../../../ci/kit-worker-loopback.mjs";
import { KEY } from "../../../test/fixtures/discord-live.ts";
import { env } from "../../../test/helpers/member-data.ts";
import { ACTORS, createVerificationDatabase, loadRecordedGameData } from "./seed-fixture.mjs";

const SELF = fileURLToPath(import.meta.url);
const ASSETS_DIR = "web/.svelte-kit/cloudflare";
const DEFAULT_ENTRY = "ci/preview-worker.mjs";
const MAX_REDIRECT_HOPS = 10;
const SYNTHETIC_AVATAR_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">' +
  '<path fill="#7a2bd1" d="M0 0h24v24H0z"/><circle cx="12" cy="12" r="6" fill="#fff"/></svg>';
const VIEWPORTS = {
  desktop: { width: 1280, height: 800 },
  mobile: { width: 390, height: 844 },
};

function usage() {
  return [
    "Usage: two-web.mjs <command> --state <dir> [options]",
    "Commands:",
    "  start       Launch isolated Worker, Chromium, and disposable Postgres DB",
    "  doctor      Verify live instance, build hash, /up, renderer, and auth",
    "  goto        Navigate a tab (creates tab/context if absent)",
    "  click       Click a control by role/name, label, testid, text, or selector",
    "  fill        Fill an input or textarea",
    "  select      Select an option in a <select>",
    "  check       Check a checkbox or radio",
    "  uncheck     Uncheck a checkbox",
    "  press       Press a keyboard key (optionally on a located control)",
    "  back        Browser Back",
    "  forward     Browser Forward",
    "  reload      Reload the current page",
    "  wait        Wait for text, role/name, testid, URL substring, or delay",
    "  text        Read text (or input value) and count of matching elements",
    "  capture     Save <out>.png and <out>.aria.txt for the active tab",
    "  state       Print URL, title, viewport, actor, cookies, and error count",
    "  clipboard   Read clipboard text in the active tab",
    "  close-tab   Close one named tab",
    "  fetch       Issue an HTTP request directly to the running Worker",
    "  db          Inspect rows in the run's disposable database",
    "  errors      List captured errors and exit 1 if any exist",
    "  reset       Close tabs, clear errors, and re-seed the disposable database",
    "  stop        Tear down Chromium, Worker, and disposable database (preserves proof)",
  ].join("\n");
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function stateFile(stateDir) {
  return join(resolve(stateDir), "instance.json");
}

function lockFile(stateDir) {
  return join(resolve(stateDir), "start.lock");
}

function logFile(stateDir) {
  return join(resolve(stateDir), "server.log");
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function isExpectedProcess(pid, expectedArgs) {
  if (!isPidAlive(pid)) return false;
  try {
    const raw = await readFile(`/proc/${pid}/cmdline`, "utf8");
    const argv = raw.split("\0").filter(Boolean);
    return expectedArgs.every((part) => argv.some((arg) => arg === part || arg.endsWith(part)));
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      try {
        await stat("/proc");
        return false;
      } catch {
        return isPidAlive(pid);
      }
    }
    return false;
  }
}

async function isServeProcess(pid, resolvedState) {
  return isExpectedProcess(pid, [SELF, "serve", resolvedState]);
}

async function isStartProcess(pid, resolvedState) {
  return isExpectedProcess(pid, [SELF, "start", resolvedState]);
}

async function readJsonFile(path) {
  const raw = await readFile(path, "utf8");
  return JSON.parse(raw);
}

async function readInstance(stateDir) {
  return readJsonFile(stateFile(stateDir));
}

async function ctlCall(stateDir, method, path, body) {
  const info = await readInstance(stateDir);
  const res = await fetch(`${info.ctlOrigin}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${info.token}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = { raw: text };
  }
  if (!res.ok) {
    throw new Error(parsed.error || `Control request failed (${res.status}): ${text}`);
  }
  return parsed;
}

function buildLocator(page, opts) {
  let loc;
  if (opts.role) {
    loc = page.getByRole(
      opts.role,
      opts.name !== undefined ? { name: opts.name, exact: Boolean(opts.exact) } : undefined,
    );
  } else if (opts.label !== undefined) {
    loc = page.getByLabel(opts.label, { exact: Boolean(opts.exact) });
  } else if (opts.testid !== undefined) {
    loc = page.getByTestId(opts.testid);
  } else if (opts.text !== undefined) {
    loc = page.getByText(opts.text, { exact: Boolean(opts.exact) });
  } else if (opts.selector !== undefined) {
    loc = page.locator(opts.selector);
  } else {
    throw new Error("Specify one of --role, --label, --testid, --text, or --selector");
  }
  if (opts.nth !== undefined) return loc.nth(Number(opts.nth));
  return loc;
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function runServe(stateDir, opts) {
  const resolvedState = resolve(stateDir);
  await mkdir(resolvedState, { recursive: true, mode: 0o700 });
  const entry = opts.entry || DEFAULT_ENTRY;
  const noDb = Boolean(opts.noDb);
  const databaseUrl = process.env.DATABASE_URL;
  if (!noDb && !databaseUrl) {
    throw new Error("Set DATABASE_URL to a disposable test database, or pass --no-db");
  }

  await stat(join(ASSETS_DIR, "_worker.js")).catch(() => {
    throw new Error("Built Worker missing. Run: npm --prefix web run build");
  });

  const bundle = await bundleCutoverAdapter(entry);
  const workerSha256 = sha256(bundle);
  const workerPort = await unusedPort();
  const ctlPort = await unusedPort();
  const origin = `http://127.0.0.1:${workerPort}`;
  const ctlOrigin = `http://127.0.0.1:${ctlPort}`;
  const token = randomBytes(32).toString("hex");

  let db;
  let worker;
  let browser;
  let server;
  const tabs = new Map();
  let ipCounter = 0;
  const errors = [];
  const recordError = (entryText) =>
    errors.push({ at: new Date().toISOString(), message: entryText });

  async function closeTab(name) {
    const entryTab = tabs.get(name);
    if (!entryTab) return false;
    tabs.delete(name);
    await entryTab.context.close().catch(() => {});
    return true;
  }

  async function closeAllTabs() {
    for (const name of [...tabs.keys()]) await closeTab(name);
  }

  let shutdownPromise;
  function shutdown() {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      try {
        await closeAllTabs();
        await browser?.close();
      } finally {
        try {
          await worker?.dispose();
        } finally {
          try {
            await db?.dispose();
          } finally {
            await rm(stateFile(resolvedState), { force: true });
            server?.close();
          }
        }
      }
    })();
    return shutdownPromise;
  }

  const onSignal = () => {
    void shutdown().finally(() => process.exit(0));
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  try {
    db = noDb ? null : await createVerificationDatabase(databaseUrl);
    const fallbackGameData = db ? null : await loadRecordedGameData();
    const respond = db ? db.respond : fallbackGameData.respond;

    const bindings = {
      APP_URL: origin,
      SESSION_SECRET: env.SESSION_SECRET,
      DISCORD_CLIENT_ID: env.DISCORD_CLIENT_ID,
      DISCORD_CLIENT_SECRET: env.DISCORD_CLIENT_SECRET,
      DISCORD_BOT_TOKEN: env.DISCORD_BOT_TOKEN,
      DISCORD_GUILD_ID: env.DISCORD_GUILD_ID,
      DISCORD_INVITE_URL: env.DISCORD_INVITE_URL,
      BOT_KEY_ID: KEY.id,
      BOT_SHARED_SECRET: KEY.secret,
      IGDB_GAMES_ENABLED: "true",
      DEALS_HUB_ENABLED: "true",
      STEAM_LINKING_ENABLED: "true",
      ACCOUNT_GAME_LISTS_ENABLED: "true",
      ACCOUNT_PRICE_ALERTS_ENABLED: "true",
      GDA_ENABLED: "true",
      GDA_API_URL: "https://gda.example.test",
      GDA_API_KEY: "synthetic-key",
      ...(db ? { DATABASE_URL: db.dbUrl, BOT_DATABASE_URL: db.dbUrl } : {}),
    };

    worker = new Miniflare(
      convertV4MiniflareOptions({
        host: "127.0.0.1",
        port: workerPort,
        modules: true,
        script: new TextDecoder().decode(bundle),
        compatibilityDate: "2026-09-29",
        compatibilityFlags: ["nodejs_compat"],
        assets: {
          directory: ASSETS_DIR,
          binding: "ASSETS",
          routerConfig: { has_user_worker: true },
        },
        bindings,
        durableObjects: { LIVE_HUB: { className: "LiveHub", useSQLite: true } },
        outboundService(request) {
          const parsed = new URL(request.url);
          const answer = respond(parsed);
          if (answer) return answer;
          if (
            parsed.origin === "https://discord.com" &&
            parsed.pathname === `/api/v10/guilds/${env.DISCORD_GUILD_ID}/scheduled-events`
          ) {
            return Response.json([]);
          }
          if (
            parsed.origin === "https://discord.com" &&
            parsed.pathname === `/api/v10/guilds/${env.DISCORD_GUILD_ID}/widget.json`
          ) {
            return Response.json({
              id: env.DISCORD_GUILD_ID,
              name: "Together We Own",
              presence_count: 21,
              members: [],
            });
          }
          recordError(`Worker outbound request ${request.url}`);
          throw new Error("Offline verification blocked outbound request");
        },
      }),
    );

    async function openTab({
      tab = "main",
      actor = "guest",
      viewport = "desktop",
      js = "on",
      clipboard = "allow",
    }) {
      if (!Object.hasOwn(ACTORS, actor)) {
        throw new Error(`Unknown actor "${actor}". Use: ${Object.keys(ACTORS).join(", ")}`);
      }
      const size = VIEWPORTS[viewport];
      if (!size) throw new Error(`Unknown viewport "${viewport}". Use: desktop, mobile`);
      if (actor !== "guest" && !db) {
        throw new Error(`Actor "${actor}" requires a database (started with --no-db)`);
      }

      await closeTab(tab);
      const context = await browser.newContext({
        baseURL: origin,
        viewport: size,
        serviceWorkers: "block",
        javaScriptEnabled: js !== "off",
        extraHTTPHeaders: { "CF-Connecting-IP": `192.0.2.${(++ipCounter % 250) + 1}` },
      });
      context.setDefaultTimeout(10_000);
      if (clipboard === "allow") {
        await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
      } else if (clipboard === "deny") {
        await context.addInitScript(() => {
          Object.defineProperty(navigator, "clipboard", {
            configurable: true,
            value: {
              writeText: () =>
                Promise.reject(new DOMException("Clipboard permission denied", "NotAllowedError")),
              readText: () =>
                Promise.reject(new DOMException("Clipboard permission denied", "NotAllowedError")),
            },
          });
        });
      }
      if (actor !== "guest") {
        const signed = await db.mintCookie(actor);
        const [name, value] = signed.split(/=(.*)/s);
        await context.addCookies([
          { name, value, domain: "127.0.0.1", path: "/", secure: true, httpOnly: true },
        ]);
      }
      await context.route("**/*", (route) => {
        const req = route.request();
        const parsed = new URL(req.url());
        if (parsed.origin === origin) return route.continue();
        if (
          parsed.origin === "https://cdn.discordapp.com" &&
          parsed.pathname.startsWith("/avatars/")
        ) {
          return route.fulfill({ contentType: "image/svg+xml", body: SYNTHETIC_AVATAR_SVG });
        }
        recordError(`Browser outbound ${req.method()} ${req.url()}`);
        return route.abort();
      });
      context.on("requestfailed", (req) => {
        const reason = req.failure()?.errorText ?? "unknown";
        if (reason !== "net::ERR_ABORTED") recordError(`Request failed ${reason} ${req.url()}`);
      });
      context.on("weberror", (err) => recordError(`Script error ${err.error().message}`));

      const tabState = {
        name: tab,
        actor,
        viewport,
        js,
        clipboard,
        context,
        page: await context.newPage(),
        lastStatus: null,
        lastRenderer: null,
      };
      tabState.page.on("response", (res) => {
        if (res.status() >= 500) recordError(`HTTP ${res.status()} ${res.url()}`);
        if (!res.request().isNavigationRequest()) return;
        tabState.lastStatus = res.status();
        tabState.lastRenderer = res.headers()["x-two-renderer"] ?? null;
        const contentType = res.headers()["content-type"] ?? "";
        if (res.ok() && contentType.includes("text/html") && tabState.lastRenderer !== "kit") {
          recordError(
            `Non-Kit HTML navigation ${res.url()} (x-two-renderer=${tabState.lastRenderer})`,
          );
        }
      });
      tabs.set(tab, tabState);
      return tabState;
    }

    function requireTab(name = "main") {
      const t = tabs.get(name);
      if (!t) throw new Error(`Tab "${name}" is not open. Call "goto --tab ${name} <path>" first.`);
      return t;
    }

    async function workerFetch({
      actor = "guest",
      method = "GET",
      path = "/",
      redirect = "manual",
      ephemeral = false,
    }) {
      if (!Object.hasOwn(ACTORS, actor)) {
        throw new Error(`Unknown actor "${actor}". Use: ${Object.keys(ACTORS).join(", ")}`);
      }
      const runRequest = async (cookie) => {
        let current = new URL(path, origin);
        assert.equal(current.origin, origin, "fetch path must stay on the local Worker origin");
        let currentMethod = method;
        for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
          const headers = { "CF-Connecting-IP": `192.0.2.${(++ipCounter % 250) + 1}` };
          if (cookie) headers.cookie = cookie;
          const res = await fetch(current, { method: currentMethod, headers, redirect: "manual" });
          const location = res.headers.get("location");
          if (redirect === "follow" && res.status >= 300 && res.status < 400 && location) {
            const next = new URL(location, current);
            if (next.origin !== origin) {
              recordError(`Fetch blocked external redirect ${next.href}`);
              throw new Error(`Refused cross-origin redirect to ${next.href} during offline fetch`);
            }
            if ([301, 302, 303].includes(res.status)) currentMethod = "GET";
            current = next;
            continue;
          }
          const body = await res.text();
          return {
            url: current.href,
            status: res.status,
            location,
            renderer: res.headers.get("x-two-renderer"),
            originHeader: res.headers.get("x-two-origin"),
            contentType: res.headers.get("content-type"),
            body,
          };
        }
        throw new Error(`Too many same-origin redirects fetching ${path}`);
      };

      if (actor === "guest") return runRequest(null);
      if (!db) throw new Error(`Actor "${actor}" requires a database`);
      if (ephemeral) return db.withEphemeralCookie(actor, runRequest);
      return runRequest(await db.mintCookie(actor));
    }

    await worker.ready;
    browser = await chromium.launch({
      args: [
        "--proxy-server=http://127.0.0.1:9",
        `--proxy-bypass-list=<-loopback>;127.0.0.1:${workerPort}`,
      ],
    });

    server = createServer(async (req, res) => {
      const send = (status, payload) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      if (req.headers.authorization !== `Bearer ${token}`) {
        return send(401, { error: "Unauthorized" });
      }
      try {
        const body = req.method === "POST" ? await readJsonBody(req) : {};
        if (req.url === "/_ctl/health" && req.method === "GET") {
          return send(200, {
            ok: true,
            pid: process.pid,
            origin,
            workerSha256,
            entry,
            dbName: db?.dbName ?? null,
            hasDb: Boolean(db),
            openTabs: [...tabs.keys()],
            errorCount: errors.length,
          });
        }
        if (req.url === "/_ctl/doctor" && req.method === "POST") {
          const currentBundle = await bundleCutoverAdapter(entry);
          const currentSha = sha256(currentBundle);
          const buildFresh = currentSha === workerSha256;
          const checks = {
            pid: process.pid,
            origin,
            workerSha256,
            buildFresh,
            dbName: db?.dbName ?? null,
          };
          const problems = [];
          if (!buildFresh) {
            problems.push("Worker bundle changed on disk since launch. Stop and start again.");
          }
          const up = await workerFetch({ path: "/up" });
          let upJson = null;
          try {
            upJson = JSON.parse(up.body);
          } catch {}
          checks.up = {
            status: up.status,
            originHeader: up.originHeader,
            healthStatus: upJson?.status ?? null,
            db: upJson?.db ?? null,
            pendingMigrations: upJson?.pending_migrations ?? null,
            appliedMigrations: Array.isArray(upJson?.migration_ledger)
              ? upJson.migration_ledger.length
              : null,
          };
          if (up.originHeader !== "two-web-next") {
            problems.push("GET /up missing x-two-origin header");
          }
          if (db) {
            if (up.status !== 200 || upJson?.db !== "ok" || upJson?.pending_migrations !== 0) {
              problems.push(
                `GET /up not ready: status=${up.status} db=${upJson?.db} pending=${upJson?.pending_migrations}`,
              );
            }
          }
          const home = await workerFetch({ path: "/" });
          checks.home = { status: home.status, renderer: home.renderer };
          if (home.status !== 200 || home.renderer !== "kit") {
            problems.push(`GET / failed: status=${home.status} renderer=${home.renderer}`);
          }
          const picker = await workerFetch({ path: "/tools/game-picker" });
          checks.gamePicker = { status: picker.status, renderer: picker.renderer };
          if (picker.status !== 200 || picker.renderer !== "kit") {
            problems.push(
              `GET /tools/game-picker failed: status=${picker.status} renderer=${picker.renderer}`,
            );
          }
          if (db) {
            const eventsPage = await workerFetch({ path: "/events" });
            checks.events = { status: eventsPage.status, renderer: eventsPage.renderer };
            if (eventsPage.status !== 200 || eventsPage.renderer !== "kit") {
              problems.push(
                `GET /events failed: status=${eventsPage.status} renderer=${eventsPage.renderer}`,
              );
            }
            const guestAuth = await workerFetch({ actor: "guest", path: "/auth/status" });
            const memberAuth = await workerFetch({
              actor: "member",
              path: "/auth/status",
              ephemeral: true,
            });
            const modAuth = await workerFetch({
              actor: "moderator",
              path: "/auth/status",
              ephemeral: true,
            });
            const memberAdmin = await workerFetch({
              actor: "member",
              path: "/admin/events",
              redirect: "manual",
              ephemeral: true,
            });
            const modAdmin = await workerFetch({
              actor: "moderator",
              path: "/admin/events",
              redirect: "manual",
              ephemeral: true,
            });
            checks.auth = {
              guest: JSON.parse(guestAuth.body),
              member: JSON.parse(memberAuth.body),
              moderator: JSON.parse(modAuth.body),
              memberAdminStatus: memberAdmin.status,
              moderatorAdminStatus: modAdmin.status,
            };
            if (checks.auth.guest.authenticated !== false) {
              problems.push("Guest /auth/status reported authenticated");
            }
            if (checks.auth.member.authenticated !== true) {
              problems.push("Member /auth/status failed");
            }
            if (checks.auth.moderator.authenticated !== true) {
              problems.push("Moderator /auth/status failed");
            }
            if (memberAdmin.status !== 403) {
              problems.push(`Member /admin/events expected 403, got ${memberAdmin.status}`);
            }
            if (modAdmin.status !== 200) {
              problems.push(`Moderator /admin/events expected 200, got ${modAdmin.status}`);
            }
          }
          if (errors.length > 0) problems.push(`Instance recorded ${errors.length} error(s)`);
          return send(200, { ok: problems.length === 0, problems, checks, errors });
        }
        if (req.url === "/_ctl/goto" && req.method === "POST") {
          const tabName = body.tab || "main";
          const existing = tabs.get(tabName);
          const needsNew =
            !existing ||
            (body.actor && body.actor !== existing.actor) ||
            (body.viewport && body.viewport !== existing.viewport) ||
            (body.js && body.js !== existing.js) ||
            (body.clipboard && body.clipboard !== existing.clipboard);
          const tab = needsNew
            ? await openTab({
                tab: tabName,
                actor: body.actor ?? existing?.actor ?? "guest",
                viewport: body.viewport ?? existing?.viewport ?? "desktop",
                js: body.js ?? existing?.js ?? "on",
                clipboard: body.clipboard ?? existing?.clipboard ?? "allow",
              })
            : existing;
          const target = new URL(body.path, origin);
          assert.equal(target.origin, origin, "Navigation must stay on the local Worker origin");
          const response = await tab.page.goto(target.href, { waitUntil: "load" });
          return send(200, {
            tab: tab.name,
            actor: tab.actor,
            viewport: tab.viewport,
            url: tab.page.url(),
            status: response?.status() ?? tab.lastStatus,
            renderer: response?.headers()["x-two-renderer"] ?? tab.lastRenderer,
            title: await tab.page.title(),
          });
        }
        if (req.url === "/_ctl/action" && req.method === "POST") {
          const tab = requireTab(body.tab);
          const { page } = tab;
          switch (body.kind) {
            case "click":
              await buildLocator(page, body).click();
              await page.waitForLoadState("load").catch(() => {});
              break;
            case "fill":
              await buildLocator(page, body).fill(body.value);
              break;
            case "select":
              await buildLocator(page, body).selectOption(body.value);
              break;
            case "check":
              await buildLocator(page, body).check();
              break;
            case "uncheck":
              await buildLocator(page, body).uncheck();
              break;
            case "press":
              if (body.role || body.label || body.testid || body.text || body.selector) {
                await buildLocator(page, body).press(body.key);
              } else {
                await page.keyboard.press(body.key);
              }
              await page.waitForLoadState("load").catch(() => {});
              break;
            case "back":
              await page.goBack({ waitUntil: "load" });
              break;
            case "forward":
              await page.goForward({ waitUntil: "load" });
              break;
            case "reload":
              await page.reload({ waitUntil: "load" });
              break;
            case "wait":
              if (body.ms !== undefined) {
                await delay(Number(body.ms));
              } else if (body.url !== undefined) {
                await page.waitForURL((u) => u.href.includes(body.url), {
                  timeout: Number(body.timeout ?? 10_000),
                });
              } else {
                await buildLocator(page, body).waitFor({
                  state: body.hidden ? "hidden" : "visible",
                  timeout: Number(body.timeout ?? 10_000),
                });
              }
              break;
            default:
              throw new Error(`Unknown action "${body.kind}"`);
          }
          return send(200, {
            tab: tab.name,
            url: page.url(),
            status: tab.lastStatus,
            title: await page.title(),
          });
        }
        if (req.url === "/_ctl/text" && req.method === "POST") {
          const tab = requireTab(body.tab);
          const loc = buildLocator(tab.page, body);
          const count = await loc.count();
          const texts = await loc.evaluateAll((els) =>
            els.map((el) =>
              el instanceof HTMLInputElement ||
              el instanceof HTMLTextAreaElement ||
              el instanceof HTMLSelectElement
                ? el.value
                : (el.textContent ?? "").replace(/\s+/g, " ").trim(),
            ),
          );
          return send(200, { tab: tab.name, count, texts });
        }
        if (req.url === "/_ctl/capture" && req.method === "POST") {
          const tab = requireTab(body.tab);
          const prefix = resolve(body.out);
          if (prefix.startsWith(`${resolvedState}/`) || prefix === resolvedState) {
            throw new Error("Proof output must live outside --state so cleanup preserves it");
          }
          await mkdir(dirname(prefix), { recursive: true });
          const pngPath = `${prefix}.png`;
          const ariaPath = `${prefix}.aria.txt`;
          await tab.page.screenshot({
            path: pngPath,
            animations: "disabled",
            fullPage: Boolean(body.fullPage),
          });
          const aria = await tab.page.locator("body").ariaSnapshot();
          await writeFile(ariaPath, `${aria}\n`, "utf8");
          return send(200, {
            tab: tab.name,
            actor: tab.actor,
            viewport: tab.viewport,
            url: tab.page.url(),
            title: await tab.page.title(),
            png: pngPath,
            aria: ariaPath,
            errorCount: errors.length,
          });
        }
        if (req.url === "/_ctl/state" && req.method === "POST") {
          const tab = requireTab(body.tab);
          const heading = await tab.page
            .getByRole("heading", { level: 1 })
            .first()
            .textContent()
            .catch(() => null);
          const cookies = await tab.context.cookies();
          return send(200, {
            tab: tab.name,
            actor: tab.actor,
            viewport: tab.viewport,
            js: tab.js,
            url: tab.page.url(),
            title: await tab.page.title(),
            heading: heading?.trim() ?? null,
            status: tab.lastStatus,
            renderer: tab.lastRenderer,
            cookieCount: cookies.length,
            errorCount: errors.length,
          });
        }
        if (req.url === "/_ctl/clipboard" && req.method === "POST") {
          const tab = requireTab(body.tab);
          const text = await tab.page.evaluate(() => navigator.clipboard.readText());
          return send(200, { tab: tab.name, text });
        }
        if (req.url === "/_ctl/close-tab" && req.method === "POST") {
          const closed = await closeTab(body.tab || "main");
          return send(200, { tab: body.tab || "main", closed });
        }
        if (req.url === "/_ctl/fetch" && req.method === "POST") {
          return send(200, await workerFetch(body));
        }
        if (req.url === "/_ctl/db" && req.method === "POST") {
          if (!db) throw new Error("Database inspection unavailable in --no-db mode");
          return send(200, { table: body.table, rows: await db.inspectTable(body.table) });
        }
        if (req.url === "/_ctl/errors" && req.method === "POST") {
          const snapshot = [...errors];
          if (body.clear) errors.length = 0;
          return send(200, { errors: snapshot });
        }
        if (req.url === "/_ctl/reset" && req.method === "POST") {
          await closeAllTabs();
          errors.length = 0;
          if (db) await db.reset();
          return send(200, { ok: true });
        }
        if (req.url === "/_ctl/shutdown" && req.method === "POST") {
          send(200, { ok: true, pid: process.pid });
          setImmediate(() => {
            void shutdown().then(() => process.exit(0));
          });
          return;
        }
        return send(404, { error: `Unknown control endpoint ${req.method} ${req.url}` });
      } catch (error) {
        return send(400, { error: error instanceof Error ? error.message : String(error) });
      }
    });

    await new Promise((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(ctlPort, "127.0.0.1", resolveListen);
    });

    const metadata = {
      pid: process.pid,
      ctlOrigin,
      token,
      origin,
      workerSha256,
      entry,
      dbName: db?.dbName ?? null,
      hasDb: Boolean(db),
      startedAt: new Date().toISOString(),
    };
    await writeFile(stateFile(resolvedState), `${JSON.stringify(metadata, null, 2)}\n`, {
      mode: 0o600,
    });
    await chmod(stateFile(resolvedState), 0o600);
  } catch (error) {
    await shutdown();
    throw error;
  }
}

async function acquireStartLock(resolvedState) {
  const path = lockFile(resolvedState);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await open(path, "wx", 0o600);
      await handle.writeFile(JSON.stringify({ starterPid: process.pid, childPid: null }));
      await handle.close();
      return path;
    } catch (error) {
      if (!(error && typeof error === "object" && error.code === "EEXIST")) throw error;
      const existing = await readJsonFile(path).catch(() => null);
      const starterAlive =
        existing?.starterPid && (await isStartProcess(existing.starterPid, resolvedState));
      const childAlive =
        existing?.childPid && (await isServeProcess(existing.childPid, resolvedState));
      if (starterAlive || childAlive) {
        throw new Error(`Startup is already in progress for ${resolvedState}`);
      }
      await rm(path, { force: true });
    }
  }
  throw new Error(`Could not acquire startup lock for ${resolvedState}`);
}

async function stopChildProcess(pid, resolvedState) {
  if (!(await isServeProcess(pid, resolvedState))) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch {}
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && (await isServeProcess(pid, resolvedState))) {
    await delay(100);
  }
}

async function cmdStart(stateDir, opts) {
  const resolvedState = resolve(stateDir);
  await mkdir(resolvedState, { recursive: true, mode: 0o700 });
  const lockPath = await acquireStartLock(resolvedState);
  let child;
  let cancelling = false;
  const cancelStartup = (signal) => {
    if (cancelling) return;
    cancelling = true;
    const code = signal === "SIGINT" ? 130 : 143;
    void (async () => {
      if (child?.pid) await stopChildProcess(child.pid, resolvedState);
      await rm(lockPath, { force: true });
      process.exit(code);
    })();
  };
  process.on("SIGINT", cancelStartup);
  process.on("SIGTERM", cancelStartup);

  try {
    const existing = await readInstance(resolvedState).catch(() => null);
    if (existing && (await isServeProcess(existing.pid, resolvedState))) {
      throw new Error(`An instance is already running for ${resolvedState} (pid ${existing.pid})`);
    }
    await rm(stateFile(resolvedState), { force: true });
    const logPath = logFile(resolvedState);
    const fd = openSync(logPath, "w", 0o600);
    const args = ["--import", "tsx", SELF, "serve", "--state", resolvedState];
    if (opts.noDb) args.push("--no-db");
    if (opts.entry) args.push("--entry", opts.entry);
    child = spawn(process.execPath, args, {
      detached: true,
      stdio: ["ignore", fd, fd],
      env: process.env,
    });
    child.unref();
    closeSync(fd);
    await writeFile(lockPath, JSON.stringify({ starterPid: process.pid, childPid: child.pid }), {
      mode: 0o600,
    });

    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline && !cancelling) {
      const info = await readInstance(resolvedState).catch(() => null);
      if (info && info.pid === child.pid) {
        const health = await ctlCall(resolvedState, "GET", "/_ctl/health").catch(() => null);
        if (health?.ok) {
          console.log(
            JSON.stringify(
              {
                ok: true,
                pid: info.pid,
                origin: info.origin,
                workerSha256: info.workerSha256,
                dbName: info.dbName,
                log: logPath,
              },
              null,
              2,
            ),
          );
          return;
        }
      }
      if (!isPidAlive(child.pid)) {
        const logTail = await readFile(logPath, "utf8").catch(() => "");
        throw new Error(`Instance exited before becoming ready:\n${logTail}`);
      }
      await delay(100);
    }
    if (cancelling) return;
    await stopChildProcess(child.pid, resolvedState);
    const logTail = await readFile(logPath, "utf8").catch(() => "");
    throw new Error(`Timed out waiting for instance startup:\n${logTail}`);
  } finally {
    process.off("SIGINT", cancelStartup);
    process.off("SIGTERM", cancelStartup);
    await rm(lockPath, { force: true });
  }
}

async function cmdStop(stateDir) {
  const resolvedState = resolve(stateDir);
  const info = await readInstance(resolvedState).catch(() => null);
  if (!info) {
    const pending = await readJsonFile(lockFile(resolvedState)).catch(() => null);
    if (pending?.childPid && (await isServeProcess(pending.childPid, resolvedState))) {
      await stopChildProcess(pending.childPid, resolvedState);
      await rm(lockFile(resolvedState), { force: true });
      await rm(stateFile(resolvedState), { force: true });
      console.log(
        JSON.stringify({ ok: true, stopped: true, pid: pending.childPid, starting: true }),
      );
      return;
    }
    console.log(JSON.stringify({ ok: true, stopped: false, reason: "no active instance" }));
    return;
  }
  const matches = await isServeProcess(info.pid, resolvedState);
  if (!matches) {
    await rm(stateFile(resolvedState), { force: true });
    console.log(
      JSON.stringify({
        ok: true,
        stopped: false,
        pid: info.pid,
        reason: "recorded process already exited",
      }),
    );
    return;
  }
  await ctlCall(resolvedState, "POST", "/_ctl/shutdown").catch(() => {});
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline && (await isServeProcess(info.pid, resolvedState))) {
    await delay(100);
  }
  if (await isServeProcess(info.pid, resolvedState)) {
    await stopChildProcess(info.pid, resolvedState);
  }
  assert.ok(
    !(await isServeProcess(info.pid, resolvedState)),
    `Instance pid ${info.pid} still alive after stop`,
  );
  await assert.rejects(fetch(info.origin), "Worker still listens after stop");
  await rm(stateFile(resolvedState), { force: true });
  console.log(
    JSON.stringify({
      ok: true,
      stopped: true,
      pid: info.pid,
      origin: info.origin,
      dbName: info.dbName,
    }),
  );
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === "--help" || command === "-h") {
    console.log(usage());
    return;
  }

  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      state: { type: "string" },
      "no-db": { type: "boolean", default: false },
      entry: { type: "string" },
      tab: { type: "string" },
      actor: { type: "string" },
      viewport: { type: "string" },
      js: { type: "string" },
      clipboard: { type: "string" },
      role: { type: "string" },
      name: { type: "string" },
      label: { type: "string" },
      testid: { type: "string" },
      text: { type: "string" },
      selector: { type: "string" },
      exact: { type: "boolean", default: false },
      nth: { type: "string" },
      value: { type: "string" },
      key: { type: "string" },
      url: { type: "string" },
      hidden: { type: "boolean", default: false },
      ms: { type: "string" },
      timeout: { type: "string" },
      out: { type: "string" },
      "full-page": { type: "boolean", default: false },
      method: { type: "string" },
      "no-redirect": { type: "boolean", default: false },
      clear: { type: "boolean", default: false },
    },
  });

  assert.ok(values.state, "Pass --state <directory>");
  const stateDir = values.state;
  const resolvedState = resolve(stateDir);

  switch (command) {
    case "serve":
      await runServe(stateDir, { noDb: values["no-db"], entry: values.entry });
      return;
    case "start":
      await cmdStart(stateDir, { noDb: values["no-db"], entry: values.entry });
      return;
    case "stop":
      await cmdStop(stateDir);
      return;
    case "doctor": {
      const info = await readInstance(stateDir).catch(() => null);
      if (!info || !(await isServeProcess(info.pid, resolvedState))) {
        console.log(
          JSON.stringify(
            {
              ok: false,
              problems: [
                info
                  ? `Instance pid ${info.pid} is not running. Run stop then start.`
                  : `No active instance in ${resolvedState}. Run start first.`,
              ],
            },
            null,
            2,
          ),
        );
        process.exit(1);
      }
      const result = await ctlCall(stateDir, "POST", "/_ctl/doctor");
      console.log(JSON.stringify(result, null, 2));
      if (!result.ok) process.exit(1);
      return;
    }
    case "goto": {
      const [path] = positionals;
      assert.ok(path, "Usage: two-web.mjs goto --state <dir> <path>");
      const result = await ctlCall(stateDir, "POST", "/_ctl/goto", {
        tab: values.tab,
        actor: values.actor,
        viewport: values.viewport,
        js: values.js,
        clipboard: values.clipboard,
        path,
      });
      console.log(JSON.stringify(result));
      return;
    }
    case "click":
    case "fill":
    case "select":
    case "check":
    case "uncheck":
    case "press":
    case "back":
    case "forward":
    case "reload":
    case "wait": {
      const result = await ctlCall(stateDir, "POST", "/_ctl/action", {
        kind: command,
        tab: values.tab,
        role: values.role,
        name: values.name,
        label: values.label,
        testid: values.testid,
        text: values.text,
        selector: values.selector,
        exact: values.exact,
        nth: values.nth,
        value: values.value,
        key: values.key,
        url: values.url,
        hidden: values.hidden,
        ms: values.ms,
        timeout: values.timeout,
      });
      console.log(JSON.stringify(result));
      return;
    }
    case "text": {
      const result = await ctlCall(stateDir, "POST", "/_ctl/text", {
        tab: values.tab,
        role: values.role,
        name: values.name,
        label: values.label,
        testid: values.testid,
        text: values.text,
        selector: values.selector,
        exact: values.exact,
        nth: values.nth,
      });
      console.log(JSON.stringify(result));
      return;
    }
    case "capture": {
      assert.ok(values.out, "Pass --out <file-prefix>");
      const result = await ctlCall(stateDir, "POST", "/_ctl/capture", {
        tab: values.tab,
        out: values.out,
        fullPage: values["full-page"],
      });
      console.log(JSON.stringify(result));
      return;
    }
    case "state": {
      const result = await ctlCall(stateDir, "POST", "/_ctl/state", { tab: values.tab });
      console.log(JSON.stringify(result));
      return;
    }
    case "clipboard": {
      const result = await ctlCall(stateDir, "POST", "/_ctl/clipboard", { tab: values.tab });
      console.log(JSON.stringify(result));
      return;
    }
    case "close-tab": {
      const result = await ctlCall(stateDir, "POST", "/_ctl/close-tab", { tab: values.tab });
      console.log(JSON.stringify(result));
      return;
    }
    case "fetch": {
      const [path] = positionals;
      assert.ok(path, "Usage: two-web.mjs fetch --state <dir> <path>");
      const result = await ctlCall(stateDir, "POST", "/_ctl/fetch", {
        actor: values.actor,
        method: values.method || "GET",
        path,
        redirect: values["no-redirect"] ? "manual" : "follow",
      });
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    case "db": {
      const [table] = positionals;
      assert.ok(
        table,
        "Usage: two-web.mjs db --state <dir> <rsvps|events|profiles|access-logs|activity-log>",
      );
      const result = await ctlCall(stateDir, "POST", "/_ctl/db", { table });
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    case "errors": {
      const result = await ctlCall(stateDir, "POST", "/_ctl/errors", { clear: values.clear });
      console.log(JSON.stringify(result, null, 2));
      if (result.errors.length > 0) process.exit(1);
      return;
    }
    case "reset": {
      const result = await ctlCall(stateDir, "POST", "/_ctl/reset");
      console.log(JSON.stringify(result));
      return;
    }
    default:
      throw new Error(`Unknown command "${command}"\n${usage()}`);
  }
}

await main();
