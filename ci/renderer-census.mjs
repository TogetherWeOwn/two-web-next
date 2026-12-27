// Asks a running site which engine wrote each response: Svelte, another HTML template, or a non-page response.
//   node ci/renderer-census.mjs [origin] [--json] [--fail-on-legacy]
// Every write is signed out or cross-origin, so the site refuses it before changing anything.
// Uses node:http because fetch() overwrites the Sec-Fetch-* headers that decide ownership.
import http from "node:http";
import https from "node:https";

const args = process.argv.slice(2);
const origin = new URL(args.find((arg) => !arg.startsWith("--")) ?? "https://togetherweown.com")
  .origin;

const browser = {
  accept: "text/html",
  "sec-fetch-dest": "document",
  "sec-fetch-mode": "navigate",
  "sec-fetch-site": "none",
};
const form = { ...browser, "content-type": "application/x-www-form-urlencoded" };
const variants = {
  browser: { headers: browser },
  plain: { headers: { accept: "*/*" } },
  head: { headers: browser, method: "HEAD" },
  data: {
    headers: { accept: "*/*", "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" },
    data: true,
  },
  signedOut: { headers: { ...form, "sec-fetch-site": "same-origin", origin }, body: "a=b" },
  crossOrigin: {
    headers: { ...form, "sec-fetch-site": "cross-site", origin: "https://example.com" },
    body: "a=b",
  },
};

const pages = [
  "/",
  "/events",
  "/events/past",
  "/e/census-missing",
  "/about",
  "/faq",
  "/privacy",
  "/rules",
  "/terms",
  "/join",
  "/auth/recover",
  "/profile",
  "/members",
  "/members/1",
  "/leaderboards/members",
  "/hotzones",
  "/hotzones/joins",
  "/hotzones/voice",
  "/hotzones/games",
  "/hotzones/census-missing",
  "/games",
  "/games/census-missing",
  "/deals",
  "/tools/crossplay-checker",
  "/tools/crossplay%2Dchecker",
  "/tools/timezone-planner",
  "/tools/timezone%2Dplanner",
  "/tools/game-picker",
  "/alerts/stop",
  "/admin",
  "/admin/events",
  "/admin/events/new",
  "/admin/events/1",
  "/admin/featured",
  "/admin/featured/new",
  "/admin/featured/1",
  "/admin/activity-log",
  "/admin/join-attempts",
  "/admin/join-attempts/1",
  "/admin/census-missing",
  "/census-missing",
];
const publicReads = [
  "/llms.txt",
  "/ll%6ds.txt",
  "/%72ules.md",
  "/%65vents.rss",
  "/event%73.ics",
  "/robots.txt",
  "/robot%73.txt",
  "/api/public/%6Aoin",
];
const readOnly = [
  "/%E0%A4%A",
  "/about/",
  "/games/",
  "/games/A%20B",
  "/api/census-missing",
  "/join/callback",
  "/auth/discord/callback",
  "/logout",
  "/mcp",
  "/csp-reports",
  "/events?month=census",
  "/hotzones?season=census",
  "/events/past?page=census",
];
const writes = [
  "POST /",
  "POST /about",
  "PUT /events/past",
  "POST /census-missing",
  "POST /admin",
  "POST /admin/events",
  "POST /admin/events/census",
  "POST /admin/events/census/publish",
  "POST /admin/events/census/cancel",
  "POST /admin/events/census/duplicate",
  "POST /admin/events/census/rsvp-pause",
  "POST /admin/featured",
  "POST /admin/featured/1",
  "POST /admin/featured/1/delete",
  "POST /e/census/rsvp",
  "PUT /events/census/rsvp",
  "PATCH /members/1",
  "POST /members/1",
  "POST /events",
  "POST /alerts/stop",
  "POST /games",
];

// Do not redirect local or staging checks to a different service.
const healthOrigins =
  origin === "https://togetherweown.com" ? [origin, `${origin}:8443`] : [origin];
const healthReads = healthOrigins.flatMap((base) =>
  ["/up", "/version"].flatMap((path) =>
    ["plain", "head"].map((variant) => ({ method: "GET", base, path, variant })),
  ),
);
const probes = [
  ...healthReads,
  ...pages.flatMap((path) =>
    ["browser", "plain", "head", "data"].map((variant) => ({ method: "GET", path, variant })),
  ),
  ...publicReads.flatMap((path) =>
    ["plain", "head"].map((variant) => ({ method: "GET", path, variant })),
  ),
  ...readOnly.map((path) => ({ method: "GET", path, variant: "browser" })),
  ...writes.flatMap((write) => {
    const [method, path] = write.split(" ");
    return ["signedOut", "crossOrigin"].map((variant) => ({ method, path, variant }));
  }),
  { method: "POST", path: "/logout", variant: "crossOrigin" },
  { method: "POST", path: "/logout/everywhere", variant: "crossOrigin" },
];

const agent = new (origin.startsWith("https:") ? https : http).Agent({
  keepAlive: true,
  maxSockets: 8,
});

function send({ method, path, variant, base = origin }) {
  const { headers, body, data, method: override } = variants[variant];
  const target = data ? `${path === "/" ? "" : path}/__data.json` : path;
  return new Promise((resolve, reject) => {
    const request = (origin.startsWith("https:") ? https : http).request(
      base + target,
      {
        agent,
        method: override ?? method,
        headers: {
          "user-agent": "two-renderer-census",
          ...headers,
          ...(body && { "content-length": body.length }),
        },
        timeout: 20_000,
      },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () =>
          resolve({ response, text: Buffer.concat(chunks).toString("utf8") }),
        );
        response.on("error", reject);
      },
    );
    request.on("timeout", () => request.destroy(new Error("timed out")));
    request.on("error", reject);
    request.end(body);
  });
}

// Svelte's server renderer always leaves block markers. A HEAD has no body, so only the header can answer.
function engineOf(probe, response, text) {
  if (probe.base && response.headers["x-two-renderer"] !== "kit") return "legacy-probe";
  if (!(response.headers["content-type"] ?? "").includes("text/html")) return "not-html";
  if (!text) return response.headers["x-two-renderer"] === "kit" ? "kit-no-body" : "legacy-no-body";
  return /<!--\[|<!--\]/.test(text) ? "svelte" : "legacy";
}

export async function census() {
  return Promise.all(
    probes.map(async (probe) => {
      const { response, text } = await send(probe);
      return {
        method: variants[probe.variant].method ?? probe.method,
        path: probe.base && probe.base !== origin ? probe.base + probe.path : probe.path,
        variant: probe.variant,
        status: response.statusCode,
        marker: response.headers["x-two-renderer"] ?? null,
        engine: engineOf(probe, response, text),
        location: response.headers.location ?? null,
        title: text.match(/<title>([^<]*)/)?.[1] ?? null,
      };
    }),
  );
}

const rows = await census();
if (args.includes("--json")) console.log(JSON.stringify(rows, null, 1));
else
  for (const row of rows)
    console.log(
      [
        row.engine.padEnd(14),
        row.status,
        (row.marker ?? "-").padEnd(3),
        row.variant.padEnd(11),
        row.method.padEnd(5),
        row.path,
        row.location ? `-> ${row.location.slice(0, 60)}` : "",
      ].join(" "),
    );
const legacy = rows.filter((row) => row.engine.startsWith("legacy"));
const count = Object.groupBy(rows, (row) => row.engine);
console.log(
  `\n${rows.length} responses: ${Object.entries(count)
    .map(([engine, list]) => `${list.length} ${engine}`)
    .join(", ")}`,
);
if (args.includes("--fail-on-legacy") && legacy.length) process.exitCode = 1;
