#!/usr/bin/env node
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { STAGING_ORIGIN } from "../ci/operator-constants.mjs";

export const STAGING_URL = STAGING_ORIGIN;
export const QA_HEADER = "X-TWO-QA-Auth";
const SESSION_COOKIE = "__Host-two_session=";

export const PREVIEW_PATH = "/admin/queue/failed/7/preview";
export const REDISPATCH_PATH = "/admin/queue/failed/7/redispatch";
export const SOURCE_EVIDENCE_PATH = "/admin/queue/source-evidence/7";

export function sessionCookieValue(res) {
  for (const raw of res.headers.getSetCookie?.() ?? []) {
    if (raw.startsWith(SESSION_COOKIE)) return raw.split(";")[0];
  }
  return null;
}

function discard(res) {
  try {
    void Promise.resolve(res.body?.cancel()).catch(() => undefined);
  } catch {
    return;
  }
}

function check(label, actual, expected) {
  const pass = actual === expected;
  return { label, actual, expected, pass };
}

function locationShape(location) {
  if (location === null) return null;
  if (location === "") return "empty";
  if (location.startsWith("//")) return "network-path";
  if (location.startsWith("/")) return "root-relative";
  return "other-location";
}

function checkLocation(label, actual, expected) {
  const result = check(label, actual, expected);
  return { ...result, actual: result.pass ? expected : locationShape(actual) };
}

/**
 * @param {{ baseUrl?: string, token: string,
 *   fetch?: (url: string, init: { method?: "POST", headers?: Record<string, string>, redirect: "manual", signal: AbortSignal, body?: string }) =>
 *     Promise<{ status: number, headers: Pick<Headers, "get" | "getSetCookie">, body?: { cancel(): Promise<unknown> } | null }>
 * }} options
 */
export async function runProbe({ baseUrl = STAGING_URL, token, fetch: send = fetch }) {
  if (baseUrl !== STAGING_URL) throw new Error("Refusing non-staging auth-wall probe target");
  if (!token) throw new Error("QA_AUTH_TOKEN is required; do not pass it as a CLI argument");
  const checks = [];
  const get = (path, extra = {}) =>
    send(`${baseUrl}${path}`, {
      headers: { ...extra },
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
  const previewGet = (path, extra = {}) => get(path, { origin: baseUrl, ...extra });
  const unsafe = (path, origin, extra = {}) =>
    send(`${baseUrl}${path}`, {
      method: "POST",
      headers: { origin, "Content-Type": "application/x-www-form-urlencoded", ...extra },
      body: "",
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });

  const guestPreview = await previewGet(PREVIEW_PATH);
  const guestPreviewLocation = guestPreview.headers.get("location");
  discard(guestPreview);
  const previewState =
    guestPreview.status === 302
      ? "enabled"
      : guestPreview.status === 404
        ? "disabled"
        : "unexpected";
  const previewWalled = previewState !== "disabled";
  checks.push(check("guest GET preview status", guestPreview.status, previewWalled ? 302 : 404));
  if (previewWalled) {
    checks.push(checkLocation("guest GET preview location", guestPreviewLocation, "/auth/discord"));
  } else {
    checks.push(checkLocation("guest GET preview location", guestPreviewLocation, null));
  }

  const guestRedispatch = await unsafe(REDISPATCH_PATH, baseUrl);
  const guestRedispatchLocation = guestRedispatch.headers.get("location");
  const guestRecovery = guestRedispatchLocation?.startsWith("/auth/recover?next=") ?? false;
  discard(guestRedispatch);
  const redispatchState =
    guestRedispatch.status === 303
      ? "enabled"
      : guestRedispatch.status === 404
        ? "disabled"
        : "unexpected";
  const redispatchWalled = redispatchState !== "disabled";
  checks.push(
    check("guest POST redispatch status", guestRedispatch.status, redispatchWalled ? 303 : 404),
  );
  if (redispatchWalled) {
    checks.push({
      label: "guest POST redispatch recovery target",
      actual: guestRecovery ? "recovery" : locationShape(guestRedispatchLocation),
      expected: "recovery",
      pass: guestRecovery,
    });
  } else {
    checks.push(checkLocation("guest POST redispatch location", guestRedispatchLocation, null));
  }

  const guestEvidence = await get(SOURCE_EVIDENCE_PATH);
  discard(guestEvidence);
  const evidenceState =
    guestEvidence.status === 403
      ? "enabled"
      : guestEvidence.status === 404
        ? "disabled"
        : "unexpected";
  const evidenceWalled = evidenceState !== "disabled";
  checks.push(
    check("guest GET source-evidence status", guestEvidence.status, evidenceWalled ? 403 : 404),
  );

  const login = async (identity) => {
    const res = await send(`${baseUrl}/auth/qa/${identity}`, {
      method: "POST",
      headers: { origin: baseUrl, [QA_HEADER]: token },
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    const cookie = sessionCookieValue(res);
    discard(res);
    if (res.status !== 204 || !cookie)
      throw new Error(`QA login as ${identity} refused (HTTP ${res.status}); no session claimed`);
    return cookie;
  };

  const memberCookie = await login("qa-member");
  {
    const res = await previewGet(PREVIEW_PATH, { Cookie: memberCookie });
    discard(res);
    checks.push(check("member GET preview status", res.status, previewWalled ? 403 : 404));
    checks.push(checkLocation("member GET preview location", res.headers.get("location"), null));
  }
  {
    const res = await unsafe(REDISPATCH_PATH, baseUrl, { Cookie: memberCookie });
    discard(res);
    checks.push(check("member POST redispatch status", res.status, redispatchWalled ? 403 : 404));
    checks.push(
      checkLocation("member POST redispatch location", res.headers.get("location"), null),
    );
  }
  {
    const res = await get(SOURCE_EVIDENCE_PATH, { Cookie: memberCookie });
    discard(res);
    checks.push(check("member GET source-evidence status", res.status, evidenceWalled ? 403 : 404));
  }

  const moderatorCookie = await login("qa-moderator");
  {
    const res = await previewGet(PREVIEW_PATH, { Cookie: moderatorCookie });
    discard(res);
    checks.push(check("moderator GET preview status", res.status, previewWalled ? 403 : 404));
    checks.push(checkLocation("moderator GET preview location", res.headers.get("location"), null));
  }
  {
    const res = await unsafe(REDISPATCH_PATH, baseUrl, { Cookie: moderatorCookie });
    discard(res);
    checks.push(
      check("moderator POST redispatch status", res.status, redispatchWalled ? 403 : 404),
    );
    checks.push(
      checkLocation("moderator POST redispatch location", res.headers.get("location"), null),
    );
  }
  {
    const res = await get(SOURCE_EVIDENCE_PATH, { Cookie: moderatorCookie });
    discard(res);
    checks.push(
      check("moderator GET source-evidence status", res.status, evidenceWalled ? 403 : 404),
    );
  }

  {
    const res = await unsafe(REDISPATCH_PATH, "https://evil.example");
    discard(res);
    checks.push(check("guest POST without trusted origin status", res.status, 403));
  }
  {
    const res = await unsafe(SOURCE_EVIDENCE_PATH, baseUrl);
    discard(res);
    checks.push(check("guest POST source-evidence status", res.status, 405));
  }

  checks.push({
    label: "preview/redispatch admission agreement",
    actual: `${previewState}/${redispatchState}`,
    expected: "matching states",
    pass: previewState === redispatchState,
  });

  const failures = checks.filter((c) => !c.pass);
  return {
    target: baseUrl,
    admission: {
      preview: previewState,
      redispatch: redispatchState,
      sourceEvidence: evidenceState,
    },
    legs: {
      guest: "oauth / recovery / bearer wall, or disabled 404",
      member: "403 wall, or disabled 404",
      moderator: "403 operator wall, or disabled 404",
    },
    hits: { qaLogin: 2, preview: 3, redispatch: 4, sourceEvidence: 4 },
    passed: checks.length - failures.length,
    failed: failures.length,
    failures: failures.slice(0, 10),
  };
}

async function main() {
  if (process.argv.length !== 2) {
    console.error("Usage: node bin/queue-authwall-probe.mjs");
    process.exitCode = 1;
    return;
  }
  const result = await runProbe({ token: process.env.QA_AUTH_TOKEN });
  console.log(JSON.stringify(result, null, 2));
  if (result.failed > 0) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(() => {
    console.error(
      "Queue auth-wall probe failed. Check the staging QA gate, throttle budget and deployment; no outcome claimed.",
    );
    process.exitCode = 1;
  });
}
