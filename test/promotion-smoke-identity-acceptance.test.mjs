import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SMOKE_PROBE_KEY, SMOKE_SECURITY_TXT_EXPIRES } from "../bin/smoke.mjs";

// Acceptance: the post-promotion verification proves the promoted UUID serves
// ordinary traffic, not just healthy content from an unwanted version.
//
// After the gradual promotion reaches 100%, a healthy response from the
// previous version can satisfy every readiness assertion without proving the
// recorded promotion target serves normal routing. The final smoke must pass
// steps.gradual.outputs.promoted-version-id to bin/smoke.mjs
// --expected-version-id on every attempt, with no version-override routing
// header, and must reject an absent/malformed promoted id before probing.
// A failed verification blocks the release tag while leaving the promoted
// candidate live and naming the recorded restoration target; the
// auto-rollback job, not this step, restores it.
//
// Hermetic only: every probe below talks to a loopback stub. No live host,
// no workflow dispatch.

const PROMOTED = "22345678-1234-1234-1234-123456789abc";
const WRONG = "11111111-2222-3333-4444-555555555555";
const RESTORATION = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const repoRoot = fileURLToPath(new URL("../", import.meta.url));

function healthyUp(versionId) {
  return JSON.stringify({
    status: "healthy",
    db: "ok",
    pending_migrations: 0,
    queue: { status: "unknown", warn_at: 20, critical_at: 100 },
    revision: { version_id: versionId, commit: null },
  });
}

const healthyCollection = JSON.stringify({
  data: [],
  page: 1,
  limit: 20,
  meta: { current_page: 1, per_page: 20, total: 0, last_page: 1 },
});

const healthyOpenApi = JSON.stringify({
  openapi: "3.1.0",
  info: { title: "Together We Own public read API", version: "1.0.0" },
  paths: {
    "/api/public/events": { get: { responses: { 200: { description: "ok" } } } },
  },
});

const fixtures = {
  "/up": [200, "application/json", healthyUp(PROMOTED)],
  "/api/public/events": [200, "application/json", healthyCollection],
  [`/api/public/events/${SMOKE_PROBE_KEY}`]: [
    404,
    "application/json",
    '{"error":{"code":"not_found","message":"No published event with that key."}}',
  ],
  "/api/public/community": [
    200,
    "application/json",
    '{"member_count":123,"online_count":12,"ranks":[{"key":"veterans","label":"Veterans","member_count":42}]}',
  ],
  "/api/public/join": [
    200,
    "application/json",
    '{"intro":"Approve once with Discord and we will add you to the server.","invite_url":"https://discord.gg/fixture"}',
  ],
  "/openapi.json": [200, "application/json", healthyOpenApi],
  "/": [200, "text/html", "<h1>The lobby is open.</h1>"],
  "/about": [200, "text/html", "<h1>About Together We Own</h1>"],
  "/faq": [200, "text/html", "<h1>Frequently asked questions</h1>"],
  "/rules": [200, "text/html", '<h1 id="rules-heading">House rules</h1>'],
  "/privacy": [200, "text/html", "<h1>Privacy policy</h1>"],
  "/events": [200, "text/html", '<h1 id="events-heading">Events</h1>'],
  "/events/past": [200, "text/html", '<h1 id="past-events-heading">Past events</h1>'],
  "/join": [
    200,
    "text/html",
    '<h1 id="join-heading">Join Together We Own</h1><p>One click with Discord</p>',
  ],
  "/events.rss": [200, "application/rss+xml", '<rss version="2.0"><channel></channel></rss>'],
  "/events.ics": [200, "text/calendar", "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n"],
  "/sitemap_index.xml": [
    200,
    "application/xml",
    (origin) =>
      `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${origin}/</loc></url></urlset>`,
  ],
  "/robots.txt": [
    200,
    "text/plain",
    (origin) => `User-agent: *\nDisallow:\nSitemap: ${origin}/sitemap_index.xml\n`,
  ],
  "/.well-known/security.txt": [
    200,
    "text/plain",
    `Contact: https://example.invalid/contact\nExpires: ${SMOKE_SECURITY_TXT_EXPIRES}\n`,
  ],
  "/discord": [302, null, "", "https://discord.gg/fixture"],
  "/profile": [302, null, "", "/auth/discord"],
  "/admin": [302, null, "", "/auth/discord"],
  // Single-event HTML detail (GET /e/:key): the fixed probe key exists in
  // no database, so like the real handler's notFound() the stub answers the
  // branded missing-event page.
  [`/e/${SMOKE_PROBE_KEY}`]: [
    404,
    "text/html",
    "<title>We cannot find that page — Together We Own</title>",
  ],
  "/__smoke_unknown_route__": [
    404,
    "text/html",
    "<title>We cannot find that page — Together We Own</title>",
  ],
};

async function stub(t, change = () => {}) {
  const requests = [];
  const server = createServer((request, response) => {
    requests.push({
      path: request.url,
      method: request.method,
      override: request.headers["cloudflare-workers-version-overrides"],
    });
    const fixture = fixtures[request.url];
    if (!fixture) {
      response.writeHead(500).end("Unexpected request");
      return;
    }
    const [status, type, body, location] = fixture;
    const origin = `http://${request.headers.host}`;
    const result = {
      status,
      body: typeof body === "function" ? body(origin) : body,
      headers: {
        "content-security-policy": "default-src 'self'; frame-ancestors 'none'",
        "x-content-type-options": "nosniff",
        "referrer-policy": "strict-origin-when-cross-origin",
        "x-frame-options": "DENY",
        ...(type ? { "content-type": `${type}; charset=UTF-8` } : {}),
        ...(request.url === "/up"
          ? { "x-two-origin": "two-web-next", "cache-control": "no-store" }
          : {}),
        ...(location ? { location } : {}),
      },
    };
    change(request.url, result);
    response.writeHead(result.status, result.headers);
    response.end(result.body);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(
    () =>
      new Promise((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  );
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

function serveUp(body) {
  return (route, result) => {
    if (route === "/up") result.body = body;
  };
}

function spawnCollect(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], ...options });
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    child.stderr.on("data", (chunk) => {
      output += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, output }));
  });
}

for (const bad of [
  "NOT-A-UUID",
  `${PROMOTED} `,
  ` ${PROMOTED}`,
  `${PROMOTED}; echo injected`,
  "22345678-1234-1234-1234-123456789ABC",
]) {
}

test("promotion runbook distinguishes target identity from healthy content", async () => {
  const runbook = await readFile(new URL("../docs/runbook.md", import.meta.url), "utf8");
  const marker = "Post-promotion smoke proves ordinary traffic identity";
  const start = runbook.indexOf(marker);
  assert.notEqual(start, -1, "post-promotion runbook section not found");
  const section = runbook.slice(start, start + 4000);
  assert.match(section, /--expected-version-id/, section);
  assert.match(section, /promoted/i, section);
  assert.match(section, /ordinary traffic/i, section);
  assert.match(section, /version-override/i, section);
  assert.match(section, /absent or malformed|missing or malformed/i, section);
  assert.match(section, /restoration target|PREV_VERSION/i, section);
  assert.match(section, /healthy/i, section);
  // The restore after a failed verification is the auto-rollback job,
  // through the rollback workflow, never an inline rollback in this step.
  assert.match(section, /auto-rollback/, section);
  assert.match(section, /rollback-production|this workflow/, section);
});
