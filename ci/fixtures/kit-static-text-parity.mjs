import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { FALLBACK_INVITE } from "../../src/invite-fallback.ts";

const appUrl = "https://static.example.test";
const apex = "https://togetherweown.com";
const invite = "https://discord.com/invite/fixture?label=caf%C3%A9#join";
const requestId = "0123456789abcdef-LHR";
const markdown = "text/markdown; charset=utf-8";
const staticCache = "public, max-age=3600";
const privateCache = "no-store, private";
const noindex = "noindex, nofollow";
const stableHeaders = [
  "allow",
  "cache-control",
  "content-security-policy",
  "content-type",
  "etag",
  "location",
  "referrer-policy",
  "reporting-endpoints",
  "vary",
  "x-content-type-options",
  "x-frame-options",
  "x-robots-tag",
];

export async function assertStaticTextParity(fetchWorker) {
  const send = async (
    path,
    { flag, status, kit, method = "GET", headers, bindings, origin = appUrl },
  ) => {
    const url = new URL(path, origin);
    const request = new Request(url, {
      method,
      headers: {
        "cf-ray": requestId,
        "x-request-id": "discard-this-fixture-id",
        host: url.host,
        origin,
        cookie: "web_session=synthetic",
        ...headers,
      },
    });
    const response = await fetchWorker(request, {
      APP_URL: origin,
      DATABASE_URL: undefined,
      DISCORD_INVITE_URL: invite.replace("caf%C3%A9", "café"),
      RULES_LAST_UPDATED: "2026-09-01",
      KIT_ROUTE_STATIC_TEXT: flag,
      ...bindings,
    });
    const label = `${method} ${path} (${flag ?? "unset"})`;
    assert.equal(response.status, status, label);
    assert.equal(response.headers.get("x-two-renderer"), kit ? "kit" : null, label);
    assert.equal(response.headers.get("x-request-id"), requestId, label);
    assert.equal(response.headers.has("set-cookie"), false, label);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff", label);
    const body = await response.text();
    if (method === "HEAD" || status === 304) assert.equal(body, "", label);
    return {
      body,
      headers: Object.fromEntries(stableHeaders.map((h) => [h, response.headers.get(h)])),
    };
  };

  const pair = async (path, status, options = {}, kit = true) => {
    const enabled = await send(path, { ...options, status, flag: "true", kit });
    const shipped = await send(path, { ...options, status, kit });
    const off = await send(path, { ...options, status, flag: "false", kit: false });
    assert.deepEqual(shipped, enabled, `${options.method ?? "GET"} ${path}: default route`);
    assert.deepEqual(enabled, off, `${options.method ?? "GET"} ${path}: wire parity`);
    return enabled;
  };

  const text = [
    ["/llms.txt", `${appUrl}/events.md`],
    ["/about.md", "Voice-first"],
    ["/faq.md", "How do I join?"],
    ["/rules.md", "1 September 2026"],
    ["/privacy.md", "\n<!-- two-policy-version: 18 -->\n"],
    ["/terms.md", "# Terms of Use"],
    ["/join.md", invite],
    ["/tools/crossplay-checker.md", "Party pools:"],
    ["/tools/timezone-planner.md", `[Open the planner](${appUrl}/tools/timezone-planner)`],
  ];
  for (const [path, phrase] of text) {
    const { body, headers } = await pair(path, 200, { headers: { accept: "text/html" } });
    assert.ok(body.includes(phrase), path);
    assert.equal(headers["content-type"], markdown, path);
    assert.equal(headers["cache-control"], staticCache, path);
    assert.equal(headers["x-robots-tag"], noindex, path);
    const bytes = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(body));
    assert.equal(headers.etag, `"${Buffer.from(bytes).toString("hex")}"`, path);
    assert.deepEqual((await pair(path, 200, { method: "HEAD" })).headers, headers, path);
    for (const [method, validator] of [
      ["GET", headers.etag],
      ["GET", `"old", W/${headers.etag}`],
      ["HEAD", "*"],
    ]) {
      const cached = await pair(path, 304, { method, headers: { "if-none-match": validator } });
      assert.deepEqual(cached.headers, { ...headers, "content-type": null }, path);
    }
  }
  const apexText = await pair("/about.md", 200, { origin: apex });
  const terms = await pair("/terms.md", 200, { origin: apex });
  assert.ok(terms.body.startsWith("# Terms of Use\n"));
  assert.ok(terms.body.includes(`Canonical page: ${apex}/terms`));
  assert.equal(terms.headers["x-robots-tag"], null);
  assert.ok(apexText.body.includes(`${apex}/about`));
  assert.equal(apexText.headers["x-robots-tag"], null);
  const stale = await pair("/about.md?fixture=kept", 200, {
    headers: { "if-none-match": '"old"' },
  });
  for (const flag of ["false", "TRUE"]) {
    assert.deepEqual(await send("/about.md", { flag, status: 200, kit: false }), stale);
  }
  const badInvite = { DISCORD_INVITE_URL: "https://discord.gg.example.test/fixture" };
  const join = await pair("/join.md", 200, { bindings: badInvite });
  assert.ok(join.body.includes(FALLBACK_INVITE));
  assert.ok(!join.body.includes(badInvite.DISCORD_INVITE_URL));

  const alerts = [];
  const logError = console.error;
  console.error = (line) => alerts.push(JSON.parse(line));
  try {
    for (const method of ["GET", "HEAD"]) {
      const { body, headers } = await pair("/discord", 302, { method, bindings: badInvite });
      assert.equal(headers.location, FALLBACK_INVITE);
      assert.equal(headers["cache-control"], privateCache);
      assert.equal(headers["content-type"], null);
      assert.equal(body, "");
    }
  } finally {
    console.error = logError;
  }
  assert.equal(alerts.length, 1, "both owners share the invite alert mute window");
  const { build_sha, release, worker_version_id, duration_ms, ...alert } = alerts[0];
  assert.equal(build_sha, release);
  if (worker_version_id !== undefined) assert.match(worker_version_id, /^[0-9a-f-]{36}$/i);
  assert.ok(Number.isFinite(duration_ms) && duration_ms >= 0, "invite alert duration");
  assert.deepEqual(alert, {
    level: "critical",
    event: "error.alert",
    fingerprint: "InviteConfigError@/discord",
    exception: "InviteConfigError",
    error_class: "InviteConfigError",
    method: "GET",
    route: "/discord",
    request_id: requestId,
    status: 302,
  });

  for (const [path, location] of [
    ["/community?utm_source=fixture", "/"],
    ["/discord?drop=1", invite],
    ["/login", "/auth/discord"],
    ["/login?next=%2Fevents%3Fview%3Dlist&drop=1", "/auth/discord?next=%2Fevents%3Fview%3Dlist"],
    ["/login?n%65xt=%2Fevents&next=%2F%2Fexample.test", "/auth/discord?next=%2Fevents"],
    ["/login?next&next=%2Fevents", "/auth/discord"],
    ["/login?next=%2F%2Fexample.test&next=%2Fevents", "/auth/discord"],
    ["/login?next=%2F%5Cexample.test", "/auth/discord"],
    ["/login?next=/a+b", "/auth/discord"],
    ["/login?next=/caf%C3%A9/%FF", "/auth/discord?next=%2Fcaf%C3%A9%2F%25FF"],
  ]) {
    for (const method of ["GET", "HEAD"]) {
      const { body, headers } = await pair(path, 302, { method });
      assert.equal(headers.location, location, path);
      assert.equal(headers["cache-control"], privateCache, path);
      assert.equal(headers["content-type"], null, path);
      assert.equal(body, "", path);
    }
  }

  for (const [path, status] of [
    ...text.map(([path]) => [path, 200]),
    ...[
      ["/community", 302],
      ["/discord", 302],
      ["/login", 302],
    ],
  ]) {
    const encoded = `/%${path.charCodeAt(1).toString(16)}${path.slice(2)}`;
    const kit = path.endsWith(".md");
    const literal = await send(path, { status, kit: true });
    assert.deepEqual(await pair(encoded, status, {}, kit), literal, encoded);
    const head = await pair(encoded, status, { method: "HEAD" }, kit);
    assert.deepEqual(head.headers, literal.headers, encoded);
    await pair(`${path}/`, 404, {}, false);
    await pair(`${path}/__data.json`, 404, {}, false);
    await pair(path, 404, { method: "POST" }, false);
  }
  await pair(
    "/login",
    403,
    { method: "POST", headers: { origin: "https://foreign.example.test" } },
    false,
  );
  await pair("/discord", 404, { headers: { host: "foreign.example.test" } }, false);
  // Static text must never claim event Markdown, even when that family rolls back.
  const rollback = { bindings: { KIT_ROUTE_EVENT_MARKDOWN: "false" } };
  await pair("/events.md", 503, rollback, false);
  const event = await pair("/e/01j0000000000000000000abcd.md?keep=1", 301, rollback, false);
  assert.equal(event.headers.location, "/e/01J0000000000000000000ABCD.md?keep=1");
}
