#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { STAGING_ORIGIN as CANONICAL_STAGING_ORIGIN } from "../ci/operator-constants.mjs";
import { isLoopbackHostname } from "../lib/loopback-hosts.mjs";
import { safeRequestId } from "../src/http/request-log.ts";

// Staging-only post-deploy probe for the session-gated event JSON contract:
// collection paging envelope,
// JSON show shape, cancelled 410 envelope. Authenticates through the staging
// QA seam (POST /auth/qa/qa-member with X-TWO-QA-Auth, same-origin POST) as
// the non-moderator qa-member identity, so drafts stay hidden and the first
// collection row is always viewer-visible. Never probes production or unknown
// hosts, and never logs the token, cookies or response bodies.
//
// Session lifecycle: after the event checks the probe also pins the QA
// session's cookie attributes (login Set-Cookie for both the session and the
// auth-status probe cookie), rotation on an authenticated page view (the new
// cookie authenticates on /auth/status, and the replayed old cookie stops
// authenticating once the bounded immediate-predecessor grace ends),
// server-side logout revocation with both cookies cleared, and that the QA
// bad-token 404 is indistinguishable from a missing-route 404. Failure
// output names attributes and states only, never a token or cookie value.
//

export const STAGING_ORIGIN = CANONICAL_STAGING_ORIGIN;
const QA_IDENTITY = "qa-member";
const QA_HEADER = "X-TWO-QA-Auth";
const SESSION_COOKIE = "__Host-two_session";
const STATUS_COOKIE = "__Host-two_session_status";
// Never a real credential: the 404-parity probe must be unable to log in.
const BAD_TOKEN = "json-smoke-bad-token";
const MISSING_ROUTE = "/auth/json-smoke-missing-route";
// Well-formed Crockford key with no fixture behind it: the guest gate runs
// before the row lookup, so this proves guest 401 without staging data.
const ABSENT_KEY = "0".repeat(26);
// Show row shape, asserted as a required subset (never exact order) so
// additive fields stay deploy-safe. `id` must never leave the server.
const REQUIRED_SHOW_KEYS = [
  "event_key",
  "title",
  "game",
  "description",
  "starts_at",
  "ends_at",
  "timezone",
  "location",
  "capacity",
  "status",
  "rsvp_open",
  "going_count",
  "waitlist_position",
];
const PRIVATE_KEYS = ["id", "attendees", "user_id", "session", "token"];

// Canonical check order for the deploy-evidence ledger. Every PASS/SKIP/FAIL
// line the probe prints uses one of these labels, and the deploy step replays
// exactly these names when the probe cannot run at all (missing QA token), so
// a skipped deploy still names each guard instead of passing silently.
export const JSON_SMOKE_CHECKS = [
  "guest collection refusal",
  "guest show refusal",
  "QA login issues a session cookie",
  "collection paging envelope",
  "malformed event_key filter",
  "JSON show",
  "cancelled show",
  "malformed show key",
  "session cookie flags",
  "status cookie flags",
  "session rotation replay",
  "logout revokes session",
  "logout clears cookies",
  "QA bad-token 404 matches missing route",
];

// The subset that guards member data: the refusals prove outsiders see
// nothing, the paging/show/cancelled checks prove drafts stay hidden from
// non-moderators, and the show-shape checks prove no private fields leave the
// server. A skip here must stay loud in deploy evidence until it passes
// (tracked follow-up: issue #531).
export const JSON_SMOKE_EXPOSURE_GUARDS = [
  "guest collection refusal",
  "guest show refusal",
  "collection paging envelope",
  "JSON show",
  "cancelled show",
  "malformed show key",
];

/** Ledger entries for a run that never probed: every check skipped with one reason. */
export function skippedLedgerEntries(reason) {
  return JSON_SMOKE_CHECKS.map((check) => ({ check, status: "skip", reason }));
}

/** The skipped entries that guard member data. Never carries secrets: entries hold check names and static reasons only. */
export function skippedExposureGuards(entries) {
  const guards = new Set(JSON_SMOKE_EXPOSURE_GUARDS);
  return entries.filter((entry) => entry?.status === "skip" && guards.has(entry.check));
}

/** Renders a ledger file as deploy evidence: a markdown section for the step
 * summary on stdout, plus a warning annotation naming every skipped exposure
 * guard on stderr. Stdout is redirected to the summary file, so the warning
 * stays in the job log where annotations pick it up. */
export function reportLedger(
  ledgerPath,
  heading,
  warnContext,
  { log = console.log, warn = console.error } = {},
) {
  const ledger = JSON.parse(readFileSync(ledgerPath, "utf8"));
  const guards = skippedExposureGuards(ledger.checks ?? []);
  log(`## ${heading}`);
  log("");
  log("```json");
  log(JSON.stringify(ledger));
  log("```");
  log("");
  if (guards.length) {
    log("Skipped exposure guards (tracked follow-up #531):");
    log("");
    for (const guard of guards) log(`- ${guard.check}: ${guard.reason}`);
    warn(
      `::warning::${warnContext}: ${guards.map((guard) => `${guard.check} (${guard.reason})`).join("; ")}. Tracked follow-up: #531`,
    );
  } else {
    log("Skipped exposure guards: none.");
  }
}

/** Writes the ledger but never throws: a reporting failure must not fail a
 * passing probe. Returns true on success; on failure emits a warning and
 * returns false so the probe result (not the evidence write) decides the exit. */
export function tryWriteLedgerFile(
  path,
  origin,
  entries,
  { log = console.log, warn = console.error } = {},
) {
  try {
    writeLedgerFile(path, origin, entries);
    return true;
  } catch (error) {
    const detail = error instanceof Error ? error.message : "unknown write error";
    warn(
      `::warning::json-smoke ledger unwritten (${detail}). Deploy evidence is incomplete; Tracked follow-up: #531`,
    );
    log(`json-smoke: ledger write failed (${detail}); probe result stands`);
    return false;
  }
}

/** Writes the per-check pass/skip/fail ledger as JSON. Atomic for one run; the deploy step publishes it as evidence. */
export function writeLedgerFile(path, origin, entries) {
  const passed = entries.filter((entry) => entry.status === "pass").length;
  const failed = entries.filter((entry) => entry.status === "fail").length;
  const skipped = entries.filter((entry) => entry.status === "skip").length;
  writeFileSync(
    path,
    `${JSON.stringify(
      {
        ledger: "json-smoke/1",
        origin,
        checks: entries,
        summary: { total: entries.length, passed, failed, skipped },
      },
      null,
      2,
    )}\n`,
  );
}

const isJson = (response) =>
  (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase() ===
  "application/json";

const errorName = (error) => (error instanceof Error ? error.name : "request error");

const setCookiesOf = (response) =>
  typeof response.headers.getSetCookie === "function"
    ? response.headers.getSetCookie()
    : [response.headers.get("set-cookie") ?? ""];

/** Parses one Set-Cookie header into `{name, value, attrs}`; attribute names are lower-cased. */
export function parseSetCookie(raw) {
  const [first = "", ...rest] = raw.split(";");
  const eq = first.indexOf("=");
  if (eq < 1) return null;
  const attrs = new Map();
  for (const part of rest) {
    const [key = "", ...value] = part.split("=");
    const name = key.trim().toLowerCase();
    if (name) attrs.set(name, value.join("=").trim());
  }
  return { name: first.slice(0, eq).trim(), value: first.slice(eq + 1).trim(), attrs };
}

const cookieNamed = (response, name) => {
  const cookies = setCookiesOf(response)
    .map(parseSetCookie)
    .filter((cookie) => cookie?.name === name);
  // Duplicates fail the gate, but retain the last value for best-effort cleanup.
  return cookies.length ? { ...cookies.at(-1), duplicate: cookies.length > 1 } : undefined;
};

// Attribute names only: a violation list can never carry a cookie value.
function hostCookieProblems(cookie) {
  const problems = [];
  if (cookie.duplicate) problems.push("duplicate Set-Cookie");
  if (!cookie.name.startsWith("__Host-")) problems.push("__Host- prefix");
  if (cookie.attrs.get("path") !== "/") problems.push("Path=/");
  if (!cookie.attrs.has("secure")) problems.push("Secure");
  if (cookie.attrs.has("domain")) problems.push("no Domain");
  return problems;
}

export function sessionCookieProblems(cookie) {
  const problems = hostCookieProblems(cookie);
  if (!cookie.attrs.has("httponly")) problems.push("HttpOnly");
  if ((cookie.attrs.get("samesite") ?? "").toLowerCase() !== "lax") problems.push("SameSite=Lax");
  const maxAge = cookie.attrs.get("max-age") ?? "";
  if (!/^\d+$/.test(maxAge) || Number(maxAge) <= 0) problems.push("positive Max-Age");
  return problems;
}

export function clearedCookieProblems(cookie) {
  const problems = hostCookieProblems(cookie);
  if (cookie.value !== "") problems.push("empty value");
  if (cookie.attrs.get("max-age") !== "0") problems.push("Max-Age=0");
  return problems;
}

// Cloudflare appends a challenge script to HTML responses. Its only per-request
// parts are the ray id and a timestamp, and the script around them has already
// changed shape once. Mask just those two values and leave every other byte in
// place: a change to Cloudflare's wrapper cannot cause a false mismatch, and a
// real difference between two pages still fails the comparison.
const CLOUDFLARE_PARAMS =
  /window\.__CF\$cv\$params=\{r:'[a-f0-9]{16}',t:'[A-Za-z0-9+/]{1,128}={0,2}'\}/gi;

/** Comparison only, not HTML sanitization. Anything that is not a well-formed ray/timestamp pair stays as is. */
export function maskCloudflareRay(html) {
  return html.replace(CLOUDFLARE_PARAMS, () => "window.__CF$cv$params={r:'',t:''}");
}

// The branded 404 embeds up to three "Happening soon" event suggestions read
// from the staging database. The two parity probes run seconds apart and can
// land on different isolates (the suggestion cache is per-isolate, 60 s), so
// the rows are staging data, not seam signal: normalize the section's inner
// content (including its static links) and leave every other byte in place.
// Only inner content is replaced — a page that drops the block, or differs
// anywhere else, still fails.
const NOT_FOUND_SUGGESTIONS =
  /(<section\b[^>]*data-testid="error-event-suggestions"[^>]*>)[\s\S]*?(<\/section>)/g;

/** Comparison only. Staging-data suggestion rows are not QA-seam signal. */
export function maskNotFoundSuggestions(html) {
  return html.replace(NOT_FOUND_SUGGESTIONS, (_, open, close) => `${open}${close}`);
}

function comparableNotFound(response, text) {
  const body = maskNotFoundSuggestions(maskCloudflareRay(text));
  const type = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  const id = safeRequestId(response.headers.get("x-request-id"));
  if (type !== "text/html" || !id) return { body, matchedReference: false };
  const open = '<code data-testid="error-support-reference">';
  const reference = `${open}${id}</code>`;
  const offset = body.indexOf(reference);
  if (offset === -1 || offset !== body.lastIndexOf(reference))
    return { body, matchedReference: false };
  return { body: body.replace(reference, `${open}</code>`), matchedReference: true };
}

function firstDifference(left, right) {
  const limit = Math.min(left.length, right.length);
  for (let index = 0; index < limit; index += 1) if (left[index] !== right[index]) return index;
  return limit;
}

function parseBody(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function isCancelledShow(response, body, eventKey) {
  if (
    response.status !== 410 ||
    !isJson(response) ||
    body?.reason !== "event_cancelled" ||
    body.message !== "This event was cancelled." ||
    body.event_key !== eventKey ||
    body.status !== "cancelled"
  )
    return false;
  if (!Object.hasOwn(body, "request_id")) return Object.keys(body).length === 4;
  const id = safeRequestId(response.headers.get("x-request-id"));
  return id !== undefined && body.request_id === id && Object.keys(body).length === 5;
}

// Product contract (src/sessions.ts SESSION_PREDECESSOR_GRACE_SECONDS): the
// immediate predecessor may keep authenticating for at most 10s after a
// winning rotation. The replay check polls past that window and fails closed
// if the old cookie still authenticates once the window has ended. Tests pass
// a short window so the loopback suite stays fast.
export const PREDECESSOR_GRACE_MS = 10_000;
const REPLAY_POLL_MS = 1_000;

export async function jsonSmoke(
  baseUrl,
  {
    token,
    timeoutMs = 5_000,
    log = console.log,
    warn = console.error,
    ledgerPath = null,
    predecessorGraceMs = PREDECESSOR_GRACE_MS,
    replayPollMs = REPLAY_POLL_MS,
  } = {},
) {
  if (typeof token !== "string" || !token) {
    throw new Error("QA_AUTH_TOKEN is required (staging QA login token)");
  }
  const base = new URL(baseUrl);
  if (
    !["http:", "https:"].includes(base.protocol) ||
    base.username ||
    base.password ||
    base.pathname !== "/" ||
    base.search ||
    base.hash
  ) {
    throw new Error(
      "base-url must be an HTTP(S) origin without credentials, path, query or fragment",
    );
  }
  const loopback = base.protocol === "http:" && isLoopbackHostname(base.hostname);
  if (base.origin !== STAGING_ORIGIN && !loopback) {
    throw new Error(
      `staging-only: refusing ${base.origin} (production and unknown hosts are never probed)`,
    );
  }

  let checks = 0;
  let failures = 0;
  let skipped = 0;
  const entries = [];
  const pass = (label) => {
    checks++;
    entries.push({ check: label, status: "pass" });
    log(`PASS ${label}`);
  };
  const skip = (label, reason) => {
    checks++;
    skipped++;
    entries.push({ check: label, status: "skip", reason });
    log(`SKIP ${label}: ${reason}`);
  };
  const fail = (label, expected, actual) => {
    checks++;
    failures++;
    entries.push({
      check: label,
      status: "fail",
      reason: `expected ${expected}; actual ${actual}`,
    });
    log(`FAIL ${label}: expected ${expected}; actual ${actual}`);
  };

  const get = (path, cookie) =>
    fetch(new URL(path, base), {
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        accept: "application/json",
        ...(cookie ? { cookie: `${SESSION_COOKIE}=${cookie}` } : {}),
      },
    });

  // Guest refusals run before login and carry no cookie.
  try {
    const response = await get("/events.json");
    const body = parseBody(await response.text());
    const ok =
      response.status === 401 &&
      isJson(response) &&
      body?.error === "unauthenticated" &&
      response.headers.get("location") === null;
    if (ok) pass("guest collection refusal");
    else
      fail(
        "guest collection refusal",
        "HTTP 401 JSON {error: unauthenticated}",
        `HTTP ${response.status}`,
      );
  } catch (error) {
    fail(
      "guest collection refusal",
      "HTTP response and body within timeout",
      error instanceof Error ? error.name : "request error",
    );
  }

  try {
    const response = await get(`/events/${ABSENT_KEY}`);
    const body = parseBody(await response.text());
    if (
      response.status === 401 &&
      isJson(response) &&
      body?.error === "unauthenticated" &&
      response.headers.get("location") === null
    ) {
      pass("guest show refusal");
    } else {
      fail(
        "guest show refusal",
        "HTTP 401 JSON {error: unauthenticated}",
        `HTTP ${response.status}`,
      );
    }
  } catch (error) {
    fail(
      "guest show refusal",
      "HTTP response and body within timeout",
      error instanceof Error ? error.name : "request error",
    );
  }

  // Same-origin QA login: the server's cross-origin gate needs an explicit
  // Origin, and the QA seam needs its header. The token travels in the header
  // only, never in a URL, and is never logged.
  let cookie = null;
  let loginResponse = null;
  try {
    const response = await fetch(new URL(`/auth/qa/${QA_IDENTITY}`, base), {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { origin: base.origin, [QA_HEADER]: token },
    });
    await response.text();
    const issued = cookieNamed(response, SESSION_COOKIE);
    if (response.status === 204 && issued?.value) {
      cookie = issued.value;
      loginResponse = response;
      pass("QA login issues a session cookie");
    } else {
      fail(
        "QA login",
        "HTTP 204 with a session cookie",
        `HTTP ${response.status} ${issued ? "with session cookie" : "without session cookie"}`,
      );
    }
  } catch (error) {
    fail(
      "QA login",
      "HTTP response within timeout",
      error instanceof Error ? error.name : "request error",
    );
  }

  const authed = [];
  const checkAuthed = (label, fn) => authed.push([label, fn]);

  checkAuthed("collection paging envelope", async () => {
    try {
      const response = await get("/events.json", cookie);
      const body = parseBody(await response.text());
      const meta = body?.meta;
      const ok =
        response.status === 200 &&
        isJson(response) &&
        Array.isArray(body?.data) &&
        typeof body?.page === "number" &&
        typeof body?.limit === "number" &&
        meta &&
        typeof meta.current_page === "number" &&
        typeof meta.per_page === "number" &&
        typeof meta.total === "number" &&
        typeof meta.last_page === "number" &&
        meta.last_page >= 1 &&
        meta.total >= body.data.length &&
        body.data.length <= body.limit;
      if (ok) pass("collection paging envelope");
      else
        fail(
          "collection paging envelope",
          "HTTP 200 {data, page, limit, meta.current_page/per_page/total/last_page}",
          `HTTP ${response.status}`,
        );
      return ok ? body : null;
    } catch (error) {
      fail(
        "collection paging envelope",
        "HTTP response and body within timeout",
        error instanceof Error ? error.name : "request error",
      );
      return null;
    }
  });

  checkAuthed("malformed event_key filter", async () => {
    try {
      const response = await get("/events.json?event_key=not-a-key", cookie);
      const body = parseBody(await response.text());
      if (response.status === 422 && isJson(response) && body?.error === "invalid_event_key") {
        pass("malformed event_key filter");
      } else {
        fail(
          "malformed event_key filter",
          "HTTP 422 JSON {error: invalid_event_key}",
          `HTTP ${response.status}`,
        );
      }
    } catch (error) {
      fail(
        "malformed event_key filter",
        "HTTP response and body within timeout",
        error instanceof Error ? error.name : "request error",
      );
    }
  });

  checkAuthed("JSON show", async (collection) => {
    const rows = collection?.data ?? [];
    if (!rows.length) {
      const empty = collection && collection.meta?.total === 0 && collection.meta?.last_page === 1;
      if (empty) skip("JSON show", "staging has no events");
      else
        fail(
          "JSON show",
          "first collection row with an event_key",
          "no usable collection envelope",
        );
      return;
    }
    const key = rows[0]?.event_key;
    if (typeof key !== "string" || !key) {
      fail("JSON show", "first collection row with an event_key", "row without event_key");
      return;
    }
    try {
      const response = await get(`/events/${key}`, cookie);
      const body = parseBody(await response.text());
      if (response.status === 200 && isJson(response) && body?.data) {
        const data = body.data;
        const missing = REQUIRED_SHOW_KEYS.filter((field) => !(field in data));
        const leaked = PRIVATE_KEYS.filter((field) => field in data);
        if (
          !missing.length &&
          !leaked.length &&
          data.event_key === key &&
          typeof data.status === "string"
        ) {
          pass("JSON show");
        } else {
          fail(
            "JSON show",
            `200 show for ${key} with the contract keys and no private fields`,
            `missing [${missing.join(",")}] leaked [${leaked.join(",")}]`,
          );
        }
      } else if (isCancelledShow(response, body, key)) {
        pass("JSON show");
      } else {
        fail("JSON show", `HTTP 200 show or 410 Gone for ${key}`, `HTTP ${response.status}`);
      }
    } catch (error) {
      fail(
        "JSON show",
        "HTTP response and body within timeout",
        error instanceof Error ? error.name : "request error",
      );
    }
  });

  checkAuthed("cancelled show", async () => {
    try {
      const response = await get("/events.json?per_page=100", cookie);
      const body = parseBody(await response.text());
      if (response.status !== 200 || !isJson(response) || !Array.isArray(body?.data)) {
        fail(
          "cancelled show",
          "HTTP 200 JSON {data: array} from cancelled-event scan",
          `HTTP ${response.status}`,
        );
        return;
      }
      const cancelled = body.data.find(
        (row) => row?.status === "cancelled" && typeof row?.event_key === "string",
      );
      if (!cancelled) {
        skip("cancelled show", "no cancelled event on the first page");
        return;
      }
      const show = await get(`/events/${cancelled.event_key}`, cookie);
      const gone = parseBody(await show.text());
      if (isCancelledShow(show, gone, cancelled.event_key)) {
        pass("cancelled show");
      } else {
        fail(
          "cancelled show",
          `HTTP 410 Gone envelope for ${cancelled.event_key}`,
          `HTTP ${show.status}`,
        );
      }
    } catch (error) {
      fail(
        "cancelled show",
        "HTTP response and body within timeout",
        error instanceof Error ? error.name : "request error",
      );
    }
  });

  checkAuthed("malformed show key", async () => {
    try {
      const response = await get("/events/bad-key", cookie);
      const body = parseBody(await response.text());
      if (response.status === 404 && isJson(response) && body?.error === "not_found") {
        pass("malformed show key");
      } else {
        fail("malformed show key", "HTTP 404 JSON {error: not_found}", `HTTP ${response.status}`);
      }
    } catch (error) {
      fail(
        "malformed show key",
        "HTTP response and body within timeout",
        error instanceof Error ? error.name : "request error",
      );
    }
  });

  if (!cookie) {
    for (const [label] of authed) skip(label, "no QA session");
  } else {
    // The show check reads the first row of the collection envelope, so the
    // collection check returns its body and every check runs in order.
    let collection = null;
    for (const [, fn] of authed) {
      const returned = await fn(collection);
      if (returned && typeof returned === "object" && Array.isArray(returned.data))
        collection = returned;
    }
  }

  // Session lifecycle. Runs after the event checks because rotation and logout
  // consume the QA session. Replays send the session cookie alone: /auth/status
  // prefers the probe cookie, whose key is stable across rotation, so a replay
  // that carried it would prove the live session rather than the old token.
  const call = (path, { method = "GET", session, headers = {} } = {}) =>
    fetch(new URL(path, base), {
      method,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { ...(session ? { cookie: `${SESSION_COOKIE}=${session}` } : {}), ...headers },
    });

  let current = cookie;
  let statusMutated = false;
  const cleanupSessions = new Set();
  // A status probe must observe without changing authentication. Track unexpected
  // bearers before reading its body, but never trust a mutating probe's verdict.
  const authenticates = async (session) => {
    const response = await call("/auth/status", {
      session,
      headers: { accept: "application/json" },
    });
    const issued = setCookiesOf(response)
      .map(parseSetCookie)
      .filter((cookie) => cookie && [SESSION_COOKIE, STATUS_COOKIE].includes(cookie.name));
    const mutated = issued.length > 0;
    if (mutated) {
      statusMutated = true;
      const bearers = issued.filter((cookie) => cookie.name === SESSION_COOKIE && cookie.value);
      if (bearers.length) {
        if (current) cleanupSessions.add(current);
        for (const bearer of bearers) cleanupSessions.add(bearer.value);
        current = bearers.at(-1).value;
      }
    }
    const body = parseBody(await response.text());
    const verdict =
      !mutated &&
      response.status === 200 &&
      isJson(response) &&
      typeof body?.authenticated === "boolean"
        ? body.authenticated
        : null;
    return { verdict, status: response.status, mutated };
  };
  const describeReplay = ({ verdict, status, mutated }, wanted) =>
    mutated
      ? "status probe issued auth cookies"
      : verdict === null
        ? `status probe HTTP ${status}`
        : wanted
          ? "rejected"
          : "still authenticates";

  const flagsExpected =
    "__Host- prefix, Path=/, Secure, HttpOnly, SameSite=Lax, positive Max-Age, no Domain";
  const lifecycleLabels = [
    "session cookie flags",
    "status cookie flags",
    "session rotation replay",
    "logout revokes session",
    "logout clears cookies",
  ];

  if (!cookie || !loginResponse) {
    for (const label of lifecycleLabels) skip(label, "no QA session");
  } else {
    for (const [label, name] of [
      ["session cookie flags", SESSION_COOKIE],
      ["status cookie flags", STATUS_COOKIE],
    ]) {
      const issued = cookieNamed(loginResponse, name);
      if (!issued) {
        fail(label, `login Set-Cookie ${name}`, "cookie not issued");
        continue;
      }
      const problems = sessionCookieProblems(issued);
      if (problems.length) fail(label, flagsExpected, `violated ${problems.join(", ")}`);
      else pass(label);
    }

    // One authenticated page view rotates the token. The predecessor stays
    // valid only inside the bounded grace window (fixed 10s from the winning
    // rotation, never extended by reads), so the replay verdict below polls
    // until that window ends instead of requiring instant death.
    try {
      const page = await call("/", { session: cookie, headers: { accept: "text/html" } });
      const rotatedAt = Date.now();
      const replacement = cookieNamed(page, SESSION_COOKIE);
      // The server may already have rotated. Cleanup must track the issued value
      // even when reading the page or checking either status response fails.
      if (replacement?.value) current = replacement.value;
      await page.text();
      const problems = [];
      if (page.status !== 200) problems.push(`page HTTP ${page.status}`);
      if (!replacement || !replacement.value) problems.push("no replacement session cookie");
      else if (replacement.value === cookie) problems.push("replacement cookie unchanged");
      else {
        const flags = sessionCookieProblems(replacement);
        if (flags.length) problems.push(`replacement cookie violated ${flags.join(", ")}`);
      }
      const replacementStatus = cookieNamed(page, STATUS_COOKIE);
      if (!replacementStatus) problems.push("no replacement status cookie");
      else {
        if (!replacementStatus.value) problems.push("empty replacement status cookie");
        const flags = sessionCookieProblems(replacementStatus);
        if (flags.length) problems.push(`replacement status cookie violated ${flags.join(", ")}`);
      }
      // Poll the old cookie until the grace window ends. Only a clean
      // `authenticated: true` verdict keeps polling (that is the grace);
      // any other verdict — outage, mutation, malformed body — still fails
      // fast, so a broken probe cannot hide behind the window. When the
      // rotation itself already failed (no distinct replacement), there is
      // no grace to wait out: judge the first verdict alone.
      const graceApplies =
        page.status === 200 && !!replacement?.value && replacement.value !== cookie;
      let old = await authenticates(cookie);
      while (graceApplies && old.verdict === true) {
        const remaining = rotatedAt + predecessorGraceMs - Date.now();
        if (remaining <= 0) {
          // The last probe may have started inside the window and returned
          // a pre-deadline verdict after it; judge one fresh post-deadline
          // probe instead of that stale verdict.
          old = await authenticates(cookie);
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, Math.min(replayPollMs, remaining)));
        old = await authenticates(cookie);
      }
      if (old.verdict !== false) problems.push(`old cookie ${describeReplay(old, false)}`);
      if (replacement?.value && replacement.value !== cookie) {
        const fresh = await authenticates(replacement.value);
        if (fresh.verdict !== true)
          problems.push(`replacement cookie ${describeReplay(fresh, true)}`);
      }
      if (problems.length)
        fail(
          "session rotation replay",
          "old cookie unauthenticated after predecessor grace and replacement authenticated on /auth/status",
          problems.join("; "),
        );
      else pass("session rotation replay");
    } catch (error) {
      fail("session rotation replay", "HTTP responses within timeout", errorName(error));
    }

    // Logout needs the correct Origin (same-origin gate) and must revoke the
    // row server-side, not only clear the browser cookie.
    const preLogout = current;
    let logout = null;
    let logoutError = null;
    try {
      logout = await call("/logout", {
        method: "POST",
        session: preLogout,
        headers: { origin: base.origin },
      });
      await logout.text();
      if (logout.status === 303) cleanupSessions.delete(preLogout);
    } catch (error) {
      logoutError = errorName(error);
    }
    if (!logout || logoutError) {
      fail("logout revokes session", "HTTP 303 within timeout", logoutError ?? "request error");
      fail("logout clears cookies", "HTTP 303 within timeout", logoutError ?? "request error");
    } else {
      const problems = [];
      if (logout.status !== 303) problems.push(`logout HTTP ${logout.status}`);
      try {
        const replay = await authenticates(preLogout);
        if (replay.verdict !== false)
          problems.push(`pre-logout cookie ${describeReplay(replay, false)}`);
      } catch (error) {
        problems.push(`status probe ${errorName(error)}`);
      }
      if (statusMutated) problems.push("status probe mutated authentication state");
      if (problems.length)
        fail(
          "logout revokes session",
          "HTTP 303 and the pre-logout cookie unauthenticated on /auth/status",
          problems.join("; "),
        );
      else pass("logout revokes session");

      const unclear = [];
      for (const [short, name] of [
        ["session", SESSION_COOKIE],
        ["status", STATUS_COOKIE],
      ]) {
        const cleared = cookieNamed(logout, name);
        if (!cleared) unclear.push(`${short} cookie not cleared`);
        else {
          const problems = clearedCookieProblems(cleared);
          if (problems.length) unclear.push(`${short} cookie violated ${problems.join(", ")}`);
        }
      }
      if (unclear.length)
        fail(
          "logout clears cookies",
          "both cookies empty with __Host- prefix, Path=/, Secure, Max-Age=0, no Domain",
          unclear.join("; "),
        );
      else pass("logout clears cookies");
    }

    // Best-effort teardown after a broken observer. Never probe these bearers
    // again: doing so could mint more sessions. Bound extra logout attempts.
    const pending = [...cleanupSessions];
    if (pending.length > 8)
      fail(
        "unexpected status session cleanup",
        "at most 8 pending bearers",
        "cleanup limit exceeded",
      );
    for (const session of pending.slice(-8)) {
      try {
        const cleanup = await call("/logout", {
          method: "POST",
          session,
          headers: { origin: base.origin },
        });
        await cleanup.text();
        if (cleanup.status !== 303)
          fail(
            "unexpected status session cleanup",
            "HTTP 303 within timeout",
            `HTTP ${cleanup.status}`,
          );
      } catch (error) {
        fail("unexpected status session cleanup", "HTTP 303 within timeout", errorName(error));
      }
    }
  }

  // Needs no session: a wrong token must be indistinguishable from a route
  // that does not exist (staging-only seam, so the seam is not discoverable).
  try {
    const attempt = { method: "POST", headers: { origin: base.origin } };
    const bad = await call(`/auth/qa/${QA_IDENTITY}`, {
      ...attempt,
      headers: { ...attempt.headers, [QA_HEADER]: BAD_TOKEN },
    });
    // Consume each body within its own request deadline, not after another fetch.
    // Everything outside the Cloudflare ray/timestamp, dynamic suggestions,
    // and each response's validated support reference must match verbatim.
    const badPage = comparableNotFound(bad, await bad.text());
    const missing = await call(MISSING_ROUTE, attempt);
    const missingPage = comparableNotFound(missing, await missing.text());
    const badBody = badPage.body;
    const missingBody = missingPage.body;
    const sameReferenceMatch = badPage.matchedReference === missingPage.matchedReference;
    const contentType = (response) => (response.headers.get("content-type") ?? "").trim();
    const sameContentType = contentType(bad) === contentType(missing);
    if (
      bad.status === 404 &&
      missing.status === 404 &&
      badBody === missingBody &&
      sameReferenceMatch &&
      sameContentType
    ) {
      pass("QA bad-token 404 matches missing route");
    } else {
      fail(
        "QA bad-token 404 matches missing route",
        "identical HTTP 404 status, content type and body (Cloudflare ray id, timestamp, staging event suggestions and matched support reference masked)",
        `HTTP ${bad.status} vs HTTP ${missing.status}${sameContentType ? "" : "; content types differ"}${sameReferenceMatch ? "" : "; only one body matches its request ID header"}${
          badBody === missingBody
            ? ""
            : `; bodies differ (${badBody.length} vs ${missingBody.length} chars, first difference at offset ${firstDifference(badBody, missingBody)})`
        }`,
      );
    }
  } catch (error) {
    fail(
      "QA bad-token 404 matches missing route",
      "HTTP responses within timeout",
      errorName(error),
    );
  }

  // The ledger is written on failure too: a red deploy keeps its evidence.
  // Reporting never decides the exit: a failed evidence write warns and the
  // probe result stands.
  if (ledgerPath) tryWriteLedgerFile(ledgerPath, base.origin, entries, { log, warn });
  log(`json-smoke: ${checks} checks, ${failures} failed, ${skipped} skipped`);
  return failures === 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const ledgerFlag = args.indexOf("--ledger");
  const ledgerPath = ledgerFlag >= 0 ? args[ledgerFlag + 1] : null;
  const rest =
    ledgerFlag >= 0
      ? args.filter((_, index) => index !== ledgerFlag && index !== ledgerFlag + 1)
      : args;
  const usage =
    "Usage: QA_AUTH_TOKEN=<staging QA token> node bin/json-smoke.mjs [--ledger <path>] <staging-base-url> | " +
    "node bin/json-smoke.mjs --skip-ledger <reason> [--ledger <path>] | " +
    "node bin/json-smoke.mjs --report-ledger <path> <heading> <warn-context>";
  const HELP = `${usage}

Staging JSON deploy-smoke probe. The token comes from env only, never argv.

Environment:
  QA_AUTH_TOKEN  staging QA login token (required for probing only)

Options:
  --ledger <path>  write JSON evidence for the run (also written when guards fail)
  --skip-ledger <reason>  replay every guard as skipped with one reason;
                   no token, no network
  --report-ledger <path> <heading> <warn-context>
                   format a ledger the probe wrote; never probes, never
                   needs a token
  --help  print this usage to stdout and exit 0; never probes, never writes

Exit codes:
  exit 0  every guard passed (or was skipped via --skip-ledger)
  exit 1  at least one guard failed
  exit 2  usage error: missing token, invalid base URL, or bad ledger arguments`;
  if (args.includes("--help")) {
    // Discovery only: usage to stdout, exit 0, zero side effects — no token
    // read, no probe, no ledger write. Checked before every other branch so
    // --help is never parsed as a base URL, a positional, or a flag value.
    console.log(HELP);
  } else if (ledgerFlag >= 0 && !ledgerPath) {
    console.error(usage);
    process.exitCode = 2;
  } else if (rest[0] === "--skip-ledger") {
    // No token, no network: replays every check as skipped with one reason so
    // a deploy that cannot probe still names each guard in its evidence.
    const reason = rest[1];
    if (!reason || rest.length !== 2) {
      console.error(usage);
      process.exitCode = 2;
    } else {
      const entries = skippedLedgerEntries(reason);
      for (const entry of entries) console.log(`SKIP ${entry.check}: ${entry.reason}`);
      if (ledgerPath) tryWriteLedgerFile(ledgerPath, null, entries);
      console.log(`json-smoke: ${entries.length} checks, 0 failed, ${entries.length} skipped`);
    }
  } else if (rest[0] === "--report-ledger") {
    // Evidence-only: formats a ledger the probe (or --skip-ledger) wrote.
    // Never probes, never needs a token.
    const [reportPath, heading, warnContext] = rest.slice(1);
    if (!reportPath || !heading || !warnContext || rest.length !== 4) {
      console.error(usage);
      process.exitCode = 2;
    } else {
      try {
        reportLedger(reportPath, heading, warnContext);
      } catch (error) {
        console.error(`json-smoke: ${error instanceof Error ? error.message : "invalid ledger"}`);
        process.exitCode = 2;
      }
    }
  } else if (rest.length !== 1) {
    console.error(usage);
    process.exitCode = 2;
  } else {
    const token = process.env.QA_AUTH_TOKEN;
    if (!token) {
      console.error("json-smoke: QA_AUTH_TOKEN is required (staging QA login token)");
      process.exitCode = 2;
    } else {
      try {
        process.exitCode = (await jsonSmoke(rest[0], { token, ledgerPath })) ? 0 : 1;
      } catch (error) {
        console.error(`json-smoke: ${error instanceof Error ? error.message : "invalid base-url"}`);
        process.exitCode = 2;
      }
    }
  }
}
