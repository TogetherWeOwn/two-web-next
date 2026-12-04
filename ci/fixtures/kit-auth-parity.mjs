import assert from "node:assert/strict";
import { chromium } from "@playwright/test";
import { PRODUCTION_APEX } from "../../src/http/robots.ts";
import { signedCookieHeader, verifySignedCookie } from "../../src/http/signed-cookie.ts";
import { OAUTH_CODE_STATE_MAX_LENGTH } from "../../src/oauth-code-state-length.ts";
import { QA_HEADER, STAGING_APP_URL } from "../../src/qa.ts";
import { SESSION_COOKIE } from "../../src/session-cookie.ts";
import {
  parseRenderedPage,
  renderedAttribute,
  renderedElements,
  renderedText,
} from "../rendered-page.mjs";

const statusName = "__Host-two_session_status";
const nextName = "__Host-two_login_next";
const intendedName = "__Host-two_login_intended";
const expiredName = "__Host-two_expired_write";
const stateName = "__Host-two_oauth_state";
const loginStart = "/auth/discord";
const encodedLoginStart = "/%61uth/%64iscord";
const callback = "/auth/discord/callback";
const encodedCallback = "/%61uth/discord/%63allback";
const joinStart = "/join/discord";
const encodedJoinStart = "/%6aoin/%64iscord";
const joinCallback = "/join/callback";
const joinStateName = "__Host-two_join_state";
const joinSourceName = "__Host-two_join_source";
const joinNextName = "__Host-two_join_next";
const joinQuery = "next=%2Fevents&source=fixture";
const ray = "0123456789abcdef-LHR";
const cookiePair = (line) => line.split(";", 1)[0];

function cookie(response, name, age) {
  const matches = response.headers.getSetCookie().filter((line) => line.startsWith(`${name}=`));
  assert.equal(matches.length, 1, `one ${name} header`);
  const line = matches[0];
  assert.ok(line.endsWith(`; Max-Age=${age}; Path=/; HttpOnly; Secure; SameSite=Lax`), name);
  return cookiePair(line);
}

function owns(response, status, kit) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get("x-two-renderer"), kit ? "kit" : null);
  assert.equal(response.headers.get("x-request-id"), ray);
  assert.match(response.headers.get("content-security-policy") ?? "", /default-src 'self'/);
}

async function assertStatusResponse(response, authenticated, { status = 200, head = false } = {}) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get("content-type"), "application/json");
  assert.equal(response.headers.get("cache-control"), "no-store, private");
  assert.equal(response.headers.get("vary"), "Cookie");
  for (const name of ["set-cookie", "etag", "last-modified", "location"])
    assert.equal(response.headers.has(name), false, name);
  assert.equal(await response.text(), head ? "" : JSON.stringify({ authenticated }));
}

function assertSessionReads(response, count) {
  assert.equal(response.headers.get("x-fixture-session-reads"), String(count));
}

async function assertNoJavaScript(origin) {
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ javaScriptEnabled: false });
    await context.route("**/*", (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
    );
    // Playwright routes only the first request in a redirect chain. Fetch
    // the real login start without following its outbound Location.
    await context.route(
      (url) => url.origin === origin && [loginStart, joinStart].includes(url.pathname),
      async (route) => {
        const joining = new URL(route.request().url()).pathname === joinStart;
        const response = await route.fetch({ maxRedirects: 0 });
        assert.equal(response.status(), 302);
        const headers = response.headers();
        assert.equal(headers["x-two-renderer"], "kit");
        const url = new URL(headers.location);
        assert.equal(url.origin + url.pathname, "https://discord.com/oauth2/authorize");
        const redirect = new URL(url.searchParams.get("redirect_uri"));
        assert.equal(redirect.href, origin + (joining ? joinCallback : callback));
        redirect.search = new URLSearchParams({
          ...(joining ? { error: "access_denied" } : { code: "fixture-code" }),
          state: url.searchParams.get("state"),
        });
        await route.fulfill({ response, headers: { ...headers, location: redirect.href } });
      },
    );
    const page = await context.newPage();
    await page.goto(origin);
    const signedIn = page.waitForResponse((r) => new URL(r.url()).pathname === callback);
    await page.getByTestId("signin").click();
    assert.equal((await signedIn).headers()["x-two-renderer"], "kit");
    const signedOut = page.waitForResponse((r) => new URL(r.url()).pathname === "/logout");
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    const response = await signedOut;
    assert.equal(response.request().method(), "POST");
    assert.equal(response.status(), 303);
    assert.equal(response.headers()["x-two-renderer"], "kit");
    await page.getByTestId("signin").waitFor();
    await page.goto(`${origin}/join?${joinQuery}`);
    const recovered = page.waitForResponse((r) => new URL(r.url()).pathname === joinCallback);
    await page.getByTestId("join-oneclick").click();
    assert.equal((await recovered).headers()["x-two-renderer"], "kit");
    assert.equal(
      await page.getByTestId("recovery-retry").getAttribute("href"),
      `${joinStart}?${joinQuery}`,
    );
    await page.getByTestId("recovery-invite").waitFor();
    const landing = await page.goto(`${origin}/auth/recover?next=%2Fprofile%3Fedit%3D1`);
    assert.equal(landing.status(), 200);
    assert.equal(landing.headers()["x-two-renderer"], "kit");
    assert.equal(
      await page.getByTestId("recovery-retry").getAttribute("href"),
      "/auth/discord?next=%2Fprofile%3Fedit%3D1",
    );
    await page.getByTestId("recovery-invite").waitFor();
  } finally {
    await browser.close();
  }
}

export async function assertAuthParity(origin, secret, browser) {
  const request = (path, { flag = "true", cookies, headers, ...init } = {}) =>
    fetch(origin + path, {
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
      ...init,
      headers: {
        "cf-ray": ray,
        "x-fixture-auth-flag": flag,
        ...(cookies ? { cookie: cookies } : {}),
        ...headers,
      },
    });
  const post = (path, { headers, body = "", ...init } = {}) =>
    request(path, {
      method: "POST",
      body,
      ...init,
      headers: { origin, "content-type": "application/x-www-form-urlencoded", ...headers },
    });
  const location = (response) => response.headers.get("location");
  const hits = (response, bucket) => Number(response.headers.get(`x-fixture-${bucket}-hits`));
  const exchanges = (response) => Number(response.headers.get("x-fixture-exchanges"));
  const start = async (flag, { path = loginStart, method = "GET" } = {}) => {
    const response = await request(
      `${path}?n%65xt=%2Fevents&next=%2Fprofile&redirect_uri=https%3A%2F%2Foutside.test&state=ignored`,
      { flag, method },
    );
    owns(response, 302, flag === "true" && path === loginStart);
    assert.equal(response.headers.get("cache-control"), "no-store, private");
    const authorize = new URL(location(response));
    assert.equal(authorize.origin + authorize.pathname, "https://discord.com/oauth2/authorize");
    const state = authorize.searchParams.get("state");
    assert.match(state, /^[0-9a-f-]{36}$/);
    assert.deepEqual(
      [...authorize.searchParams],
      [
        ["response_type", "code"],
        ["client_id", "ci-fixture-client"],
        ["scope", "identify guilds.join"],
        ["redirect_uri", origin + callback],
        ["state", state],
      ],
    );
    assert.equal(response.headers.get("x-fixture-journey-calls"), "sweep,issue");
    assert.equal(response.headers.getSetCookie().length, 2);
    assertSessionReads(response, 0);
    assert.equal(await response.text(), "");
    const pair = cookie(response, stateName, 600);
    const next = cookie(response, nextName, 600);
    assert.equal(await verifySignedCookie(pair.slice(stateName.length + 1), secret), state);
    assert.equal(await verifySignedCookie(next.slice(nextName.length + 1), secret), "/events");
    return {
      state,
      cookies: `${pair}; ${next}`,
      exchanges: exchanges(response),
    };
  };

  await assertDiscordRedirectParity(request);
  const headLogout = { method: "HEAD", headers: { origin } };
  const direct = await request("/logout", { ...headLogout, flag: "false" });
  const enabled = await request("/logout", headLogout);
  owns(enabled, direct.status, false);
  assert.equal(location(enabled), location(direct));
  // The untrusted signer and oversized value preserve the journey. A handoff
  // from Kit to Hono spends it once, including when both owners see the retry.
  const issued = await start("true", { method: "HEAD" });
  assert.equal(issued.exchanges, 0);
  const query = new URLSearchParams({ state: issued.state, code: "fixture-code" });
  const wrong = await signedCookieHeader(stateName, issued.state, "fixture wrong signer");
  const stray = await request(`${callback}?${query}`, { cookies: cookiePair(wrong) });
  owns(stray, 302, true);
  assert.equal(location(stray), "/?n=signin_failed");
  assert.equal(stray.headers.has("set-cookie"), false);
  assert.equal(stray.headers.get("x-fixture-journey-calls"), "");
  assert.equal(exchanges(stray), issued.exchanges);
  for (const key of ["code", "state"]) {
    const overBound = new URLSearchParams(query);
    overBound.set(key, "x".repeat(OAUTH_CODE_STATE_MAX_LENGTH + 1));
    const oversized = await request(`${callback}?${overBound}`, { cookies: issued.cookies });
    owns(oversized, 302, true);
    assert.equal(location(oversized), "/?n=signin_failed");
    assert.equal(oversized.headers.has("set-cookie"), false);
    assert.equal(oversized.headers.get("x-fixture-journey-calls"), "");
    assert.equal(exchanges(oversized), issued.exchanges);
    assert.equal(hits(oversized, "login-callback"), hits(stray, "login-callback"));
  }
  await assertDiscordCallbackFailures(request, query, issued, hits, exchanges);
  const success = await request(`${encodedCallback}?${query}`, { cookies: issued.cookies });
  owns(success, 302, false);
  assert.equal(location(success), "/events");
  assert.equal(exchanges(success), issued.exchanges + 1);
  assert.equal(hits(success, "login-callback"), hits(stray, "login-callback") + 1);
  assert.equal(success.headers.get("x-fixture-journey-calls"), "consume:auth");
  cookie(success, stateName, 0);
  const bearer = cookie(success, SESSION_COOKIE, 7200);
  const statusKey = cookie(success, statusName, 7200);
  const replay = await request(`${callback}?${query}`, { cookies: issued.cookies });
  owns(replay, 302, true);
  assert.equal(location(replay), "/?n=signin_failed");
  assert.equal(replay.headers.has("set-cookie"), false);
  assert.equal(replay.headers.has("x-fixture-issued"), false);
  assert.equal(replay.headers.get("x-fixture-journey-calls"), "consume:auth");
  assert.equal(exchanges(replay), exchanges(success));
  assert.equal(hits(replay, "login-callback"), hits(success, "login-callback") + 1);

  const handoff = await start("unset");
  const denial = `${callback}?${new URLSearchParams({ state: handoff.state, error: "access_denied" })}`;
  const pending = cookiePair(await signedCookieHeader(expiredName, "pending|/events", secret));
  const denied = await request(denial, { cookies: `${handoff.cookies}; ${pending}` });
  owns(denied, 302, true);
  assert.equal(location(denied), "/?n=signin_denied");
  cookie(denied, stateName, 0);
  cookie(denied, nextName, 0);
  cookie(denied, expiredName, 0);
  assert.ok(!denied.headers.getSetCookie().some((line) => line.startsWith(`${SESSION_COOKIE}=`)));
  const reused = await request(denial, { flag: "false", cookies: handoff.cookies });
  assert.equal(location(reused), "/?n=signin_denied");
  assert.equal(reused.headers.has("set-cookie"), false);
  assert.equal(reused.headers.get("x-fixture-exchanges"), "1");

  const status = async (cookies, expected, flag = "true") => {
    const response = await request("/auth/status", { cookies, flag });
    owns(response, 200, flag === "true");
    await assertStatusResponse(response, expected);
  };

  const [first, sibling, other, expired] = await (await post("/__fixture/auth-sessions")).json();
  await assertStatusParity({ origin, request, hits, bearer, statusKey, expired, pending });
  for (const path of ["/logout", "/logout/everywhere"]) {
    const foreignHost = await post(path, {
      cookies: first,
      headers: { "x-fixture-foreign-host": "1" },
    });
    owns(foreignHost, 404, false);
    assert.equal(foreignHost.headers.has("set-cookie"), false);
    assert.equal(hits(foreignHost, "logout"), 0);

    // Native form requests get the same branded refusal. JSON callers keep
    // the correlated envelope and neither caller spends a logout hit.
    for (const accept of ["text/html", "application/json"]) {
      const headers = { origin: "https://foreign.example.test", accept };
      const direct = await post(path, { flag: "false", headers, cookies: first });
      const kit = await post(path, { headers, cookies: first });
      owns(kit, 403, true);
      assert.equal(kit.headers.get("vary"), "Accept");
      assert.equal(kit.headers.get("cache-control"), "no-store, private");
      assert.equal(kit.headers.has("set-cookie"), false);
      assert.equal(await kit.text(), await direct.text());
      assert.equal(hits(kit, "logout"), 0);
    }
    const large = await post(path, { body: "x".repeat(4097), cookies: first });
    owns(large, 413, true);
    assert.equal(large.headers.has("set-cookie"), false);
    assert.equal(hits(large, "logout"), 0);
  }

  const clear = (response) => {
    assert.equal(location(response), "/");
    cookie(response, SESSION_COOKIE, 0);
    cookie(response, statusName, 0);
    cookie(response, expiredName, 0);
  };
  const logoutAcrossOwners = async (bearer, statusKey, logoutFlag, callbackFlag) => {
    for (const pair of [bearer, statusKey]) {
      await status(pair, true, callbackFlag);
      await status(pair, true, logoutFlag);
    }
    // A status cookie on the POST could revoke the lineage independently.
    const logout = await post("/logout", { flag: logoutFlag, cookies: bearer });
    owns(logout, 303, logoutFlag === "true");
    clear(logout);
    // Resend the original cookies to the issuer. Deletion headers alone
    // would not prove that the shared session was revoked.
    for (const pair of [bearer, statusKey]) await status(pair, false, callbackFlag);
  };
  await logoutAcrossOwners(bearer, statusKey, "true", "false");
  await status(first, true);
  await status(sibling, true);
  const outage = await post("/logout/everywhere", {
    cookies: `${sibling}; ${pending}`,
    headers: { accept: "text/html", "x-fixture-revoke-outage": "1" },
  });
  owns(outage, 503, true);
  assert.match(outage.headers.get("content-type") ?? "", /text\/html/i);
  assert.equal(outage.headers.get("cache-control"), "no-store, private");
  assert.equal(outage.headers.get("vary"), "Accept");
  assert.equal(outage.headers.get("retry-after"), "60");
  assert.equal(outage.headers.has("set-cookie"), false);
  assert.equal(location(outage), null);
  await status(sibling, true);
  const all = await post("/logout/everywhere", {
    cookies: `${sibling}; ${pending}`,
    body: new URLSearchParams({ next: "/profile", padding: "" }).toString().padEnd(4096, "x"),
  });
  owns(all, 303, true);
  clear(all);
  assert.equal(hits(all, "logout"), 3);
  await status(first, false, "false");
  await status(sibling, false, "false");
  await status(other, true);

  // The encoded path stays on Hono with the flag on. Kit consumes its
  // journey and Hono can still revoke the resulting session.
  const reverse = await start("true", { path: encodedLoginStart });
  assert.equal(reverse.exchanges, exchanges(replay));
  const reverseQuery = new URLSearchParams({ state: reverse.state, code: "fixture-code" });
  const kitSignIn = await request(`${callback}?${reverseQuery}`, {
    method: "HEAD",
    cookies: `${reverse.cookies}; ${pending}`,
    headers: { "x-fixture-callback-moderator": "1" },
  });
  owns(kitSignIn, 302, true);
  assert.equal(location(kitSignIn), "/events");
  assert.equal(kitSignIn.headers.get("cache-control"), "no-store, private");
  assert.equal(await kitSignIn.text(), "");
  cookie(kitSignIn, stateName, 0);
  cookie(kitSignIn, nextName, 0);
  const [clearNotice, restoreNotice] = kitSignIn.headers
    .getSetCookie()
    .filter((line) => line.startsWith(`${expiredName}=`));
  assert.match(clearNotice, /; Max-Age=0;/);
  assert.match(restoreNotice, /; Max-Age=600;/);
  assert.equal(
    await verifySignedCookie(cookiePair(restoreNotice).slice(expiredName.length + 1), secret),
    "restored|/events",
  );
  assert.equal(kitSignIn.headers.get("x-fixture-journey-calls"), "consume:auth");
  assert.match(kitSignIn.headers.get("x-fixture-issued") ?? "", /^\d+:true:true$/);
  assert.equal(exchanges(kitSignIn), reverse.exchanges + 1);
  const honoReplay = await request(`${callback}?${reverseQuery}`, {
    flag: "false",
    cookies: reverse.cookies,
  });
  owns(honoReplay, 302, false);
  assert.equal(location(honoReplay), "/?n=signin_failed");
  assert.equal(honoReplay.headers.has("set-cookie"), false);
  assert.equal(honoReplay.headers.has("x-fixture-issued"), false);
  assert.equal(honoReplay.headers.get("x-fixture-journey-calls"), "consume:auth");
  assert.equal(exchanges(honoReplay), exchanges(kitSignIn));
  await logoutAcrossOwners(
    cookie(kitSignIn, SESSION_COOKIE, 7200),
    cookie(kitSignIn, statusName, 7200),
    "false",
    "true",
  );
  console.log("PASS signed session and one-shot OAuth continuity across both auth owner flips");

  // Manual cutover runs the installed fixture without a browser.
  const getStart = await start("true");
  const getDenial = new URLSearchParams({ state: getStart.state, error: "access_denied" });
  const cancelled = await request(`${callback}?${getDenial}`, {
    flag: "false",
    cookies: getStart.cookies,
  });
  owns(cancelled, 302, false);
  assert.equal(location(cancelled), "/?n=signin_denied");
  cookie(cancelled, stateName, 0);
  cookie(cancelled, nextName, 0);
  assert.equal(exchanges(cancelled), getStart.exchanges);
  console.log("PASS installed Kit GET login initiation and Hono callback without a browser");

  if (browser) {
    await assertNoJavaScript(origin);
    console.log(
      "PASS Kit auth native sign-in, sign-out and Join recovery with JavaScript disabled",
    );
  }

  await assertDiscordLoginFailures(request, hits);

  const spent = await post("/logout", {
    flag: "false",
    headers: { "x-fixture-fill-logout-budget": "1", accept: "application/json" },
  });
  const limited = await post("/logout/everywhere", { headers: { accept: "application/json" } });
  owns(spent, 429, false);
  owns(limited, 429, true);
  assert.equal(limited.headers.get("retry-after"), "30");
  assert.equal(limited.headers.has("set-cookie"), false);
  assert.deepEqual(await limited.json(), await spent.json());
  for (const path of ["/logout", "/logout/everywhere"]) {
    const large = await post(path, {
      cookies: other,
      headers: { accept: "application/json" },
      duplex: "half",
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("field=".padEnd(4096, "x")));
          controller.enqueue(new Uint8Array([120]));
          controller.close();
        },
      }),
    });
    owns(large, 413, true);
    assert.equal(large.headers.has("set-cookie"), false);
    assert.equal(hits(large, "logout"), 30);
    assert.equal((await large.json()).reason, "payload_too_large");
  }
  await status(other, true);
  console.log("PASS installed Kit logout admission, revocation and shared throttle");
  await assertJoinParity(origin, secret, request, hits, location);
  await assertJoinCallbackPartialFailure(request);
  await assertJoinAdmissionFailures(secret, request, hits);
  await assertQaParity(request, post, hits);
  await assertRecoveryParity(secret, request, hits);
  await assertStatusBudget(request, hits, statusKey);
  console.log(
    "PASS Kit auth ownership, OAuth handoff and replay, session status and logout refusals",
  );
}

async function assertDiscordCallbackFailures(request, query, issued, hits, exchanges) {
  const cases = [
    { flag: "false", method: "GET", fault: "outage", accept: "text/html" },
    { flag: "true", method: "GET", fault: "outage", accept: "application/json" },
    { flag: "true", method: "HEAD", fault: "outage", accept: "text/html" },
    { flag: "true", method: "GET", fault: "unclassified", accept: "text/html" },
  ];
  for (const [index, { flag, method, fault, accept }] of cases.entries()) {
    const response = await request(`${callback}?${query}`, {
      flag,
      method,
      cookies: issued.cookies,
      headers: { accept, "x-fixture-callback-fault": fault },
    });
    const outage = fault === "outage";
    owns(response, outage ? 503 : 302, flag === "true");
    assert.equal(response.headers.get("cache-control"), "no-store, private");
    assert.equal(response.headers.has("set-cookie"), false);
    assert.equal(response.headers.has("x-fixture-issued"), false);
    assert.equal(response.headers.get("x-fixture-journey-calls"), "consume:auth");
    // The callback URL carries code and state: Referer carries only the origin.
    assert.equal(response.headers.get("referrer-policy"), "strict-origin");
    assert.equal(hits(response, "login-callback"), index + 1);
    assert.equal(exchanges(response), issued.exchanges);
    if (!outage) {
      assert.equal(response.headers.get("location"), "/?n=signin_failed");
      continue;
    }
    assert.equal(response.headers.has("location"), false);
    assert.equal(response.headers.get("vary"), "Accept");
    assert.equal(response.headers.get("retry-after"), "60");
    assert.ok(response.headers.get("content-type")?.startsWith(accept));
    if (method === "HEAD") assert.equal(await response.text(), "");
    else if (accept === "text/html") assert.match(await response.text(), /We will be right back/);
    else {
      assert.deepEqual(await response.json(), {
        error: "db_unavailable",
        message: "The service is temporarily unavailable. Try again shortly.",
        request_id: ray,
      });
    }
  }
  console.log("PASS installed Discord callback consume failures preserve the journey");
}

async function assertDiscordLoginFailures(request, hits) {
  const assertNoEffects = (response, journeyCalls) => {
    assert.equal(response.headers.get("cache-control"), "no-store, private");
    assert.equal(response.headers.get("x-fixture-journey-calls"), journeyCalls);
    assert.equal(response.headers.has("set-cookie"), false);
    assert.equal(response.headers.has("x-fixture-issued"), false);
    assertSessionReads(response, 0);
  };

  let faultHits = 0;
  for (const flag of ["false", "true"]) {
    for (const [fault, calls] of [
      ["store", ""],
      ["sweep", "sweep"],
      ["issue", "sweep,issue"],
      ["refuse", "sweep,issue"],
    ]) {
      const failed = await request(`${loginStart}?next=%2Fevents`, {
        flag,
        method: flag === "true" ? "HEAD" : "GET",
        headers: { "x-fixture-oauth-start-fault": fault },
      });
      owns(failed, 302, flag === "true");
      assertNoEffects(failed, calls);
      assert.equal(failed.headers.get("location"), "/?n=signin_failed");
      assert.equal(hits(failed, "login-redirect"), ++faultHits);
      assert.equal(await failed.text(), "");
    }
  }

  // Prime one below the limit. The detached HEAD spends the tenth hit
  // before the legacy alias and Kit both see the exhausted budget.
  const last = await request(`${loginStart}?next=%2F%2Foutside.test`, {
    method: "HEAD",
    headers: { "x-fixture-fill-login-budget": "1" },
  });
  owns(last, 302, true);
  assert.equal(hits(last, "login-redirect"), 10);
  cookie(last, stateName, 600);
  cookie(last, nextName, 0);
  assert.equal(await last.text(), "");
  for (const [path, method] of [
    [encodedLoginStart, "GET"],
    [loginStart, "GET"],
    [loginStart, "HEAD"],
  ]) {
    const refused = await request(path, { method, headers: { accept: "application/json" } });
    owns(refused, 429, path === loginStart);
    assertNoEffects(refused, "");
    assert.equal(refused.headers.has("location"), false);
    assert.equal(refused.headers.get("retry-after"), "30");
    assert.equal(refused.headers.get("vary"), "Accept");
    assert.equal(hits(refused, "login-redirect"), 10);
    if (method === "HEAD") assert.equal(await refused.text(), "");
    else {
      const body = await refused.json();
      assert.equal(body.code, "rate_limited");
      assert.equal(body.request_id, ray);
    }
  }
  console.log(
    "PASS installed Discord login initiation shares the throttle and fails without cookies",
  );
}

async function assertDiscordRedirectParity(request) {
  const path = "/auth/discord/redirect";
  const headers = { "if-none-match": "*", "sec-fetch-site": "same-origin" };
  const assertRedirect = async (response, kit, next) => {
    owns(response, 302, kit);
    const location = next ? `/auth/discord?${new URLSearchParams({ next })}` : "/auth/discord";
    assert.equal(response.headers.get("location"), location);
    assert.equal(response.headers.get("cache-control"), "no-store, private");
    for (const name of ["set-cookie", "etag", "last-modified", "x-fixture-issued"])
      assert.equal(response.headers.has(name), false, name);
    assert.equal(response.headers.get("x-fixture-exchanges"), "0");
    assertSessionReads(response, 0);
    assert.equal(await response.text(), "");
  };

  for (const flag of ["unset", "TRUE"]) {
    const response = await request(`${path}?next=%2Fevents&code=ignored`, { flag, headers });
    await assertRedirect(response, false, "/events");
  }

  const atBound = `/${"界".repeat(170)}a`;
  const cases = [
    ["state=ignored&code=ignored&redirect_uri=ignored", null],
    ["next=%2Fevents&code=ignored", "/events"],
    ["next=%2Fevents%3Ftab%3Dall%26sort%3Dasc%23list", "/events?tab=all&sort=asc#list"],
    ["next=/events?q=a=b", "/events?q=a=b"],
    ["next=/first&next=/second", "/first"],
    ["source=ignored&n%65xt=/first&next=/second", "/first"],
    ["next=/first&n%65xt=/second", "/first"],
    ["next&next=/second", null],
    ["n%65xt=&next=/second", null],
    ["next=%2F%2Foutside.test&next=/events", null],
    ["next=%2F%5Coutside.test", null],
    ["next=/events%0D%0A", null],
    ["next=/events?q=a+b", null],
    ["next=/events?q=a%2Bb", "/events?q=a+b"],
    ["next=%2Fevents%ZZ%FF", "/events%ZZ%FF"],
    ["next=%2F%FF", null],
    [new URLSearchParams({ next: atBound }).toString(), atBound],
    [new URLSearchParams({ next: atBound + "a" }).toString(), null],
  ];
  for (const flag of ["false", "true"]) {
    for (const method of ["GET", "HEAD"]) {
      for (const [query, next] of cases) {
        const response = await request(`${path}?${query}`, { flag, method, headers });
        await assertRedirect(response, flag === "true", next);
      }
      const alias = await request("/%61uth/discord/%72edirect?next=%2Fevents", {
        flag,
        method,
        headers,
      });
      await assertRedirect(alias, false, "/events");
    }
    for (const [method, suffix, extraHeaders] of [
      ["GET", path + "/"],
      ["POST", path],
      ["GET", "/auth/discord/%2572edirect"],
      ["GET", "/auth%2Fdiscord/redirect"],
      ["GET", path + "/__data.json"],
      ["HEAD", "/%61uth/discord/redirect/__data.json"],
      ["GET", path + "/%5F%5Fdata.json"],
      ["GET", path, { "x-fixture-foreign-host": "1" }],
    ]) {
      const response = await request(`${suffix}?next=%2Fevents`, {
        flag,
        method,
        headers: { ...headers, ...extraHeaders },
      });
      owns(response, 404, false);
      assert.equal(response.headers.has("location"), false);
      assert.equal(response.headers.has("set-cookie"), false);
      assertSessionReads(response, 0);
      await response.arrayBuffer();
    }
  }
  console.log(
    "PASS installed Discord redirect parity for literal routes, query parsing and aliases",
  );
}

async function assertStatusParity({ origin, request, hits, bearer, statusKey, expired, pending }) {
  const path = "/auth/status";
  const headers = { "if-none-match": "*", "if-modified-since": "Wed, 21 Oct 2015 07:28:00 GMT" };
  let readHits;
  for (const flag of ["unset", "TRUE"]) {
    const guest = await request(path, { flag, headers });
    owns(guest, 200, false);
    await assertStatusResponse(guest, false);
    assertSessionReads(guest, 0);
    readHits = hits(guest, "events-read");
  }
  for (const flag of ["false", "true"]) {
    for (const [cookies, expected, reads] of [
      [pending, false, 0],
      [expired, false, 1],
      [bearer, true, 1],
      [statusKey, true, 1],
      [`${expired}; ${statusKey}`, true, 1],
      [statusKey.replace(statusName, SESSION_COOKIE), false, 0],
    ]) {
      for (const method of ["GET", "HEAD"]) {
        const response = await request(path, { method, flag, cookies, headers });
        owns(response, 200, flag === "true");
        await assertStatusResponse(response, expected, { head: method === "HEAD" });
        assertSessionReads(response, reads);
        assert.equal(hits(response, "events-read"), ++readHits);
      }
    }
    // Status outages leave tabs in the unknown state and never clear a cookie.
    for (const cookies of [bearer, statusKey]) {
      const response = await request(path, {
        flag,
        cookies,
        headers: { ...headers, "x-fixture-status-outage": "1" },
      });
      owns(response, 503, flag === "true");
      await assertStatusResponse(response, false, { status: 503 });
      assertSessionReads(response, 1);
      assert.equal(hits(response, "events-read"), ++readHits);
    }
    for (const method of ["GET", "HEAD"]) {
      const alias = await request("/auth/%73tatus", { method, flag, cookies: bearer, headers });
      owns(alias, 200, false);
      await assertStatusResponse(alias, true, { head: method === "HEAD" });
      assertSessionReads(alias, 1);
      assert.equal(hits(alias, "events-read"), ++readHits);
    }
    for (const [method, suffix, extraHeaders] of [
      ["GET", path + "/"],
      ["POST", path],
      ["GET", "/auth/%2573tatus"],
      ["GET", path + "/__data.json"],
      ["HEAD", "/%61uth/status/__data.json"],
      ["GET", path + "/%5F%5Fdata.json"],
      ["GET", path, { "x-fixture-foreign-host": "1" }],
    ]) {
      const response = await request(suffix, {
        method,
        flag,
        cookies: bearer,
        headers: { origin, "sec-fetch-site": "same-origin", ...extraHeaders },
      });
      owns(response, 404, false);
      assert.equal(response.headers.has("set-cookie"), false);
      assertSessionReads(response, 0);
      assert.equal(hits(response, "events-read"), readHits);
    }
  }
  console.log("PASS installed auth status parity for exact routes, aliases and refused variants");
}

async function assertStatusBudget(request, hits, statusKey) {
  for (const accept of ["application/json", "text/html"]) {
    for (const method of ["GET", "HEAD"]) {
      const init = { method, cookies: statusKey, headers: { accept } };
      const hono = await request("/auth/status", {
        ...init,
        flag: "false",
        headers: { ...init.headers, "x-fixture-fill-read-budget": "1" },
      });
      const kit = await request("/auth/status", init);
      owns(hono, 429, false);
      owns(kit, 429, true);
      for (const response of [hono, kit]) {
        assert.equal(response.headers.get("retry-after"), "30");
        assert.equal(response.headers.get("cache-control"), "no-store, private");
        assert.equal(response.headers.get("vary"), "Accept");
        assert.equal(response.headers.has("set-cookie"), false);
        assertSessionReads(response, 0);
      }
      assert.equal(hits(kit, "events-read"), hits(hono, "events-read"));
      const body = await hono.text();
      assert.equal(await kit.text(), body);
      if (method === "HEAD") assert.equal(body, "");
      else if (accept === "application/json") assert.equal(JSON.parse(body).request_id, ray);
      else {
        const support = recoveryElement(parseRenderedPage(body), "code", "error-support-reference");
        assert.ok(support);
        assert.equal(renderedText(support), ray);
      }
    }
  }
  console.log("PASS installed auth status uses the shared read budget before session access");
}

function recoveryElement(page, tag, testId) {
  return [...renderedElements(page, { tag })].find(
    (element) => renderedAttribute(element, "data-testid") === testId,
  );
}

function hasScript(node) {
  return node.nodeName === "script" || node.childNodes?.some(hasScript) === true;
}

async function assertRecoveryParity(secret, request, hits) {
  const path = "/auth/recover";
  const next = "/profile?edit=1";
  const query = `?next=${encodeURIComponent(next)}`;
  const restored = cookiePair(await signedCookieHeader(expiredName, `restored|${next}`, secret));
  const production = { "x-fixture-auth-app": "production" };

  for (const [mount, method, headers, kit] of [
    [path, "GET", {}, true],
    [path, "HEAD", {}, true],
    ["/%61uth/%72ecover", "GET", {}, true],
    [path, "GET", production, false],
    [path, "HEAD", production, false],
  ]) {
    const response = await request(mount + query, {
      method,
      cookies: restored,
      headers: { ...headers, "if-none-match": "*" },
    });
    owns(response, 200, kit);
    assert.equal(response.headers.get("cache-control"), "no-store, private");
    assert.equal(response.headers.get("vary"), "Cookie");
    assert.equal(response.headers.get("etag"), null);
    assert.equal(response.headers.get("last-modified"), null);
    assert.equal(response.headers.getSetCookie().length, 1, "only the intended cookie is written");
    const pair = cookie(response, intendedName, 600);
    assert.equal(await verifySignedCookie(pair.slice(intendedName.length + 1), secret), next);
    const html = await response.text();
    if (method === "HEAD") assert.equal(html, "");
    else {
      const page = parseRenderedPage(html);
      const retry = recoveryElement(page, "a", "recovery-retry");
      assert.match(renderedText(page), /Your earlier changes were not saved/);
      assert.ok(retry, "the recovery retry link is visible");
      assert.equal(renderedAttribute(retry, "href"), `/auth/discord${query}`);
      assert.equal(recoveryElement(page, undefined, "auth-error"), undefined);
      assert.equal(hasScript(page), false);
    }
  }

  const before = await request(path + query, { method: "HEAD" });
  owns(before, 200, true);
  for (const [method, suffix] of [
    ["GET", "/auth/recover/__data.json"],
    ["HEAD", "/%61uth/recover/__data.json"],
    ["GET", "/auth/recover/%5F%5Fdata.json"],
    ["GET", "/auth/%2572ecover"],
    ["GET", "/auth/recover/"],
    ["POST", path],
  ]) {
    const response = await request(suffix + query, {
      method,
      headers: { "sec-fetch-site": "same-origin" },
    });
    owns(response, 404, false);
    assert.equal(response.headers.has("set-cookie"), false);
    for (const bucket of ["events-read", "login-recover"])
      assert.equal(hits(response, bucket), hits(before, bucket), `${suffix}: ${bucket} untouched`);
    assert.match(response.headers.get("content-type") ?? "", /^text\/html\b/i);
    const page = parseRenderedPage(await response.text());
    assert.equal(recoveryElement(page, "a", "recovery-retry"), undefined);
  }

  for (const headers of [{}, production]) {
    const refused = await request(path + query, {
      headers: { ...headers, "x-fixture-fill-recovery-budget": "1", accept: "text/html" },
    });
    owns(refused, 429, false);
    assert.equal(refused.headers.get("retry-after"), "30");
    assert.equal(refused.headers.get("cache-control"), "no-store, private");
    assert.equal(refused.headers.get("vary"), "Accept");
    assert.equal(refused.headers.has("set-cookie"), false);
    const page = parseRenderedPage(await refused.text());
    const support = recoveryElement(page, "code", "error-support-reference");
    assert.ok(support, "the rate-limit support reference is visible");
    assert.equal(renderedText(support), ray);
  }
  console.log(
    "PASS installed recovery document, throttling and rollback with no data representation",
  );
}

async function assertJoinParity(origin, secret, request, hits, location) {
  const overlong = "x".repeat(OAUTH_CODE_STATE_MAX_LENGTH + 1);
  for (const [method, path] of [
    ["POST", joinStart],
    ["GET", `${joinCallback}/?code=${overlong}`],
    ["GET", `/join/%63allback?code=${overlong}`],
    ["GET", `${joinCallback}/__data.json`],
  ]) {
    const init = { method, headers: { origin } };
    const hono = await request(path, { ...init, flag: "false" });
    const enabled = await request(path, init);
    owns(enabled, hono.status, false);
    assert.equal(location(enabled)?.split("?")[0], location(hono)?.split("?")[0]);
    assert.equal(enabled.headers.has("set-cookie"), false);
  }
  const production = await request(`${joinCallback}?code=${overlong}`, {
    flag: "unset",
    headers: { "x-fixture-auth-app": "production" },
  });
  owns(production, 200, false);
  assert.equal(production.headers.has("set-cookie"), false);
  for (const flag of ["unset", "true"]) {
    const document = await request(`/join?${joinQuery}`, { flag });
    owns(document, 200, true);
    assert.match(await document.text(), /data-testid="join-oneclick"/);
  }
  const foreign = await request(joinStart, { headers: { "x-fixture-foreign-host": "1" } });
  owns(foreign, 404, false);
  assert.equal(foreign.headers.has("set-cookie"), false);
  const head = await request(joinCallback, { method: "HEAD" });
  owns(head, 200, true);
  assert.equal(await head.text(), "");
  assert.equal(head.headers.has("set-cookie"), false);

  for (const flag of ["unset", "true"]) {
    const method = flag === "true" ? "HEAD" : "GET";
    const start = await request(
      `${joinStart}?n%65xt=%2Fevents&source=fixture&next=%2Fprofile&source=different`,
      { flag, method },
    );
    owns(start, 302, flag === "true");
    assert.equal(start.headers.get("cache-control"), "no-store, private");
    assert.equal(start.headers.get("x-fixture-journey-calls"), "sweep,issue");
    assertSessionReads(start, 0);
    assert.equal(await start.text(), "");
    const authorize = new URL(location(start));
    assert.equal(authorize.origin + authorize.pathname, "https://discord.com/oauth2/authorize");
    assert.equal(authorize.searchParams.get("redirect_uri"), origin + joinCallback);
    assert.equal(authorize.searchParams.get("scope"), "identify guilds.join");
    const state = authorize.searchParams.get("state");
    const values = [
      [joinStateName, state],
      [joinNextName, "/events"],
      [joinSourceName, "fixture"],
    ];
    const jar = [];
    for (const [name, value] of values) {
      const pair = cookie(start, name, 600);
      assert.equal(await verifySignedCookie(pair.slice(name.length + 1), secret), value);
      jar.push(pair);
    }
    const cookies = jar.join("; ");
    const callbackUrl = `${joinCallback}?st%61te=${state}&c%6fde=fixture-code&state=stale&code=${overlong}&error=&error=access_denied`;
    const oversized = await request(
      `${joinCallback}?${new URLSearchParams({
        state,
        code: overlong,
      })}`,
      { cookies },
    );
    owns(oversized, 200, true);
    assert.equal(oversized.headers.has("set-cookie"), false);
    assert.equal(hits(oversized, "join"), hits(start, "join"));
    assert.match(renderedText(parseRenderedPage(await oversized.text())), /Join link expired/);
    if (flag === "unset") {
      const outage = await request(callbackUrl, {
        cookies,
        headers: { accept: "application/json", "x-fixture-callback-fault": "outage" },
      });
      owns(outage, 503, true);
      assert.equal(outage.headers.get("retry-after"), "60");
      assert.equal(outage.headers.get("x-fixture-journey-calls"), "consume:join");
      assert.equal(
        outage.headers.get("x-fixture-exchanges"),
        start.headers.get("x-fixture-exchanges"),
      );
      assert.equal(outage.headers.has("set-cookie"), false);
      assert.equal((await outage.json()).error, "db_unavailable");
    }
    const response = await request(callbackUrl, {
      flag: flag === "true" ? "false" : "true",
      method: flag === "unset" ? "HEAD" : "GET",
      cookies,
    });
    owns(response, 302, flag !== "true");
    assert.equal(location(response), "/events");
    assert.equal(hits(response, "join"), hits(start, "join") + 1);
    for (const [name] of values) cookie(response, name, 0);
    cookie(response, SESSION_COOKIE, 7200);
    cookie(response, statusName, 7200);
    cookie(response, "__Host-two_join_result", 600);
    assert.equal(await response.text(), "");
    assert.equal(
      Number(response.headers.get("x-fixture-exchanges")),
      Number(start.headers.get("x-fixture-exchanges")) + 1,
    );
    assert.equal(
      Number(response.headers.get("x-fixture-join-attempts")),
      Number(start.headers.get("x-fixture-join-attempts")) + 1,
    );
    const replay = await request(callbackUrl, { flag, cookies });
    owns(replay, 200, flag === "true");
    assert.equal(replay.headers.get("cache-control"), "no-store, private");
    assert.equal(replay.headers.has("set-cookie"), false);
    assert.equal(replay.headers.get("x-fixture-journey-calls"), "consume:join");
    assert.equal(
      replay.headers.get("x-fixture-exchanges"),
      response.headers.get("x-fixture-exchanges"),
    );
    assert.equal(
      replay.headers.get("x-fixture-join-attempts"),
      response.headers.get("x-fixture-join-attempts"),
    );
    const retry = recoveryElement(parseRenderedPage(await replay.text()), "a", "recovery-retry");
    assert.ok(retry);
    assert.equal(renderedAttribute(retry, "href"), `${joinStart}?${joinQuery}`);
  }
  console.log("PASS Kit Join OAuth ownership, signed cookies, cross-owner handoff and replay");
}

async function assertJoinCallbackPartialFailure(request) {
  const headers = { "x-fixture-callback-fault": "status-hash" };
  for (const flag of ["false", "true"]) {
    const start = await request(`${joinStart}?${joinQuery}`, { flag, headers });
    const state = new URL(start.headers.get("location")).searchParams.get("state");
    const names = [joinStateName, joinSourceName, joinNextName];
    const cookies = names.map((name) => cookie(start, name, 600)).join("; ");
    const query = new URLSearchParams({ state, code: "fixture-code" });
    const failed = await request(`${joinCallback}?${query}`, { flag, headers, cookies });
    owns(failed, 500, flag === "true");
    assert.equal(failed.headers.get("cache-control"), "no-store, private");
    assert.equal(failed.headers.get("x-fixture-journey-calls"), "consume:join");
    assert.equal(failed.headers.has("location"), false);
    for (const name of names) assert.equal(cookie(failed, name, 0), `${name}=`);
    cookie(failed, SESSION_COOKIE, 7200);
    assert.equal(failed.headers.getSetCookie().length, 4);
    const support = recoveryElement(
      parseRenderedPage(await failed.text()),
      "code",
      "error-support-reference",
    );
    assert.ok(support);
    assert.equal(renderedText(support), ray);
  }
}

async function assertJoinAdmissionFailures(secret, request, hits) {
  let faultHits = 0;
  for (const flag of ["false", "true"]) {
    for (const [fault, calls] of [
      ["sweep", "sweep"],
      ["issue", "sweep,issue"],
      ["refuse", "sweep,issue"],
    ]) {
      const failed = await request(`${joinStart}?${joinQuery}`, {
        flag,
        method: flag === "true" ? "HEAD" : "GET",
        headers: { "x-fixture-oauth-start-fault": fault },
      });
      owns(failed, 302, flag === "true");
      assert.equal(failed.headers.get("cache-control"), "no-store");
      assert.equal(failed.headers.get("location"), `/join?notice=start-failed&${joinQuery}`);
      assert.equal(failed.headers.has("set-cookie"), false);
      assert.equal(failed.headers.get("x-fixture-journey-calls"), calls);
      assert.equal(hits(failed, "join"), ++faultHits);
      assert.equal(await failed.text(), "");
    }
  }

  const last = await request(`${joinStart}?next=%2F%2Foutside.test&source=a%2Fb`, {
    method: "HEAD",
    headers: { "x-fixture-fill-join-budget": "1" },
  });
  owns(last, 302, true);
  assert.equal(hits(last, "join"), 10);
  cookie(last, joinStateName, 600);
  assert.equal(cookie(last, joinSourceName, 0), `${joinSourceName}=`);
  assert.equal(cookie(last, joinNextName, 0), `${joinNextName}=`);
  assert.equal(await last.text(), "");
  const overlong = "x".repeat(OAUTH_CODE_STATE_MAX_LENGTH + 1);
  for (const [path, method, kit] of [
    [encodedJoinStart, "GET", false],
    [joinStart, "HEAD", true],
    [joinCallback, "GET", true],
    [`${joinCallback}?code=${overlong}&error=access_denied`, "GET", true],
  ]) {
    const refused = await request(path, { method, headers: { accept: "application/json" } });
    owns(refused, 429, kit);
    assert.equal(hits(refused, "join"), 10);
    assert.equal(refused.headers.get("retry-after"), "30");
    assert.equal(refused.headers.get("cache-control"), "no-store, private");
    assert.equal(refused.headers.get("vary"), "Accept");
    assert.equal(refused.headers.has("set-cookie"), false);
    assert.equal(refused.headers.has("location"), false);
    assert.equal(refused.headers.get("x-fixture-journey-calls"), "");
    if (method === "HEAD") assert.equal(await refused.text(), "");
    else {
      const body = await refused.json();
      assert.equal(body.code, "rate_limited");
      assert.equal(body.request_id, ray);
    }
  }
  // Both owners call one Fetch start, so a refused GET is byte-identical.
  const bytes = async (response) => [
    response.status,
    ...["content-type", "cache-control", "retry-after", "vary", "set-cookie", "location"].map(
      (name) => response.headers.get(name),
    ),
    Buffer.from(await response.clone().arrayBuffer()),
  ];
  // Each owner must negotiate the right representation, not merely agree.
  const negotiated = async (response, accept, code) => {
    const type = response.headers.get("content-type");
    const body = await response.clone().text();
    if (accept === "application/json") {
      assert.equal(type, "application/json");
      assert.equal(
        JSON.parse(body)[code === 429 ? "code" : "error"],
        code === 429 ? "rate_limited" : "db_unavailable",
      );
    } else {
      assert.equal(type, "text/html; charset=UTF-8");
      assert.match(body, /^\s*<!doctype html>/i);
      assert.match(body, new RegExp(ray));
    }
  };
  for (const accept of ["application/json", "text/html"]) {
    const [kit, hono] = await Promise.all(
      ["true", "false"].map((flag) => request(joinStart, { flag, headers: { accept } })),
    );
    owns(kit, 429, true);
    owns(hono, 429, false);
    for (const response of [kit, hono]) await negotiated(response, accept, 429);
    assert.deepEqual(await bytes(kit), await bytes(hono), accept);
  }
  // A classified throttle-store outage fails closed with the same 503 on both owners.
  for (const accept of ["application/json", "text/html"]) {
    const [kit, hono] = await Promise.all(
      ["true", "false"].map((flag) =>
        request(joinStart, {
          flag,
          headers: { accept, "x-fixture-oauth-start-fault": "throttle-outage" },
        }),
      ),
    );
    owns(kit, 503, true);
    owns(hono, 503, false);
    assert.equal(kit.headers.get("retry-after"), "60");
    assert.equal(kit.headers.has("set-cookie"), false);
    assert.equal(kit.headers.has("location"), false);
    for (const response of [kit, hono]) {
      assert.equal(response.headers.get("x-fixture-journey-calls"), "");
      await negotiated(response, accept, 503);
    }
    assert.deepEqual(await bytes(kit), await bytes(hono), `outage ${accept}`);
  }
  console.log("PASS installed Join start caps the shared throttle before issuing cookies");

  const restored = cookiePair(await signedCookieHeader(expiredName, "restored|/events", secret));
  for (const flag of ["false", "true"]) {
    for (const method of ["GET", "HEAD"]) {
      const param = method === "GET" ? "code" : "state";
      const recovery = await request(`${joinCallback}?${param}=${overlong}`, {
        flag,
        method,
        cookies: restored,
        headers: { "x-fixture-freeze": "true" },
      });
      owns(recovery, 200, flag === "true");
      assert.equal(hits(recovery, "join"), 10);
      assert.equal(recovery.headers.get("x-fixture-journey-calls"), "");
      assert.equal(recovery.headers.get("cache-control"), "no-store, private");
      const body = await recovery.text();
      if (method === "HEAD") {
        assert.equal(body, "");
        assert.equal(recovery.headers.has("set-cookie"), false);
      } else {
        cookie(recovery, expiredName, 0);
        assert.equal(recovery.headers.getSetCookie().length, 1);
        assert.match(recovery.headers.get("vary") ?? "", /\bCookie\b/i);
        const page = parseRenderedPage(body);
        const notices = [...renderedElements(page, { role: "status" })]
          .map((element) => renderedAttribute(element, "data-testid"))
          .filter((id) => id === "auth-error" || id === "freeze-banner");
        assert.deepEqual(notices, ["auth-error", "freeze-banner"]);
        assert.match(renderedText(page), /Join link expired/);
      }
    }
  }
  console.log(
    "PASS installed Join callback preserves oversized refusal and recovery banners at the shared cap",
  );
}

async function assertQaParity(request, post, hits) {
  const qa = "/auth/qa/qa-member";
  const credential = "synthetic-qa-proof".repeat(2);
  const qaHeaders = {
    origin: STAGING_APP_URL,
    "x-fixture-auth-app": "staging",
    "x-fixture-qa-config": credential,
    [QA_HEADER]: credential,
  };
  const unknown = await post("/auth/qa/unknown", { headers: qaHeaders });
  owns(unknown, 404, true);
  const refusal = await unknown.text();
  assert.equal(unknown.headers.get("x-fixture-qa-calls"), "");
  const production = { "x-fixture-auth-app": "production", origin: `https://${PRODUCTION_APEX}` };
  for (const [flag, headers, status, kit] of [
    ["true", { [QA_HEADER]: "wrong" }, 404, true],
    ["true", { [QA_HEADER]: "" }, 404, true],
    ["true", { "x-fixture-qa-config": "" }, 404, true],
    ["true", { "x-fixture-qa-config": "too-short" }, 404, true],
    ["false", { [QA_HEADER]: "wrong" }, 404, false],
    ["true", production, 404, false],
    ["false", production, 404, false],
    ["true", { "x-fixture-foreign-host": "1" }, 404, false],
    [
      "true",
      { origin: "https://foreign.example.test", "sec-fetch-site": "same-origin" },
      403,
      true,
    ],
  ]) {
    const response = await post(qa, {
      flag,
      headers: { ...qaHeaders, ...headers },
      body: "x".repeat(4097),
    });
    owns(response, status, kit);
    if (status === 404) assert.equal(await response.text(), refusal);
    assert.equal(response.headers.has("set-cookie"), false);
    assert.equal(response.headers.has("x-fixture-issued"), false);
    assert.equal(response.headers.get("x-fixture-qa-calls"), "");
    assert.equal(hits(response, "qa-login"), 0);
  }
  for (const [method, path] of [
    ["GET", qa],
    ["HEAD", qa],
    ["POST", `${qa}/`],
    ["POST", `${qa}/__data.json`],
    ["POST", "/auth/qa/%71a-member"],
  ]) {
    const headers = { ...qaHeaders, [QA_HEADER]: "wrong" };
    const direct = await request(path, { method, headers, flag: "unset" });
    const enabled = await request(path, { method, headers });
    owns(enabled, direct.status, false);
    assert.equal(enabled.headers.has("set-cookie"), false);
    assert.equal(hits(enabled, "qa-login"), 0);
  }
  const oversized = await post(qa, { headers: qaHeaders, body: "x".repeat(4097) });
  owns(oversized, 413, true);
  assert.equal(hits(oversized, "qa-login"), 0);
  assert.equal(oversized.headers.has("set-cookie"), false);
  assert.equal(oversized.headers.get("x-fixture-qa-calls"), "");
  for (const [path, flag, issued, count] of [
    [qa, "unset", "900000000000001396:true:false", 1],
    ["/auth/qa/qa-moderator", "true", "900000000000001397:true:true", 2],
  ]) {
    const response = await post(path, { flag, headers: qaHeaders, body: "x".repeat(4096) });
    owns(response, 204, flag === "true");
    assert.equal(response.headers.get("x-fixture-issued"), issued);
    assert.equal(response.headers.get("x-fixture-qa-calls"), "throttle,roster,session");
    assert.equal(hits(response, "qa-login"), count);
    const bearer = cookie(response, SESSION_COOKIE, 7200);
    cookie(response, statusName, 7200);
    assert.equal(await response.text(), "");
    const status = await request("/auth/status", {
      cookies: bearer,
      flag: "false",
      headers: qaHeaders,
    });
    assert.deepEqual(await status.json(), { authenticated: true });
  }
  const json = { ...qaHeaders, accept: "application/json" };
  const spent = await post(qa, {
    flag: "false",
    headers: { ...json, "x-fixture-fill-qa-budget": "1" },
  });
  const limited = await post(qa, { headers: json });
  owns(spent, 429, false);
  owns(limited, 429, true);
  assert.equal(limited.headers.get("retry-after"), "30");
  assert.equal(limited.headers.has("set-cookie"), false);
  assert.equal(hits(limited, "qa-login"), 10);
  assert.equal(limited.headers.get("x-fixture-qa-calls"), "throttle");
  assert.deepEqual(await limited.json(), await spent.json());
  const streamed = await post(qa, {
    headers: json,
    duplex: "half",
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(4096));
        controller.enqueue(new Uint8Array(1));
        controller.close();
      },
    }),
  });
  owns(streamed, 413, true);
  assert.equal(streamed.headers.has("set-cookie"), false);
  assert.equal(hits(streamed, "qa-login"), 10);
  assert.equal(streamed.headers.get("x-fixture-qa-calls"), "");
  assert.equal((await streamed.json()).reason, "payload_too_large");
  console.log("PASS installed Kit QA admission, ordered session writes and shared throttle");
}
