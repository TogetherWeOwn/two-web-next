import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  assertErrorRateIdentifiers,
  buildErrorRateQuery,
  errorRateWindowSince,
  evaluateErrorRate,
  parseErrorRateResponse,
  parseWindowStartIso,
} from "./gradual-promote.mjs";
import { readResponseJson } from "../../lib/response-body.mjs";

const GRAPHQL_URL = "https://api.cloudflare.com/client/v4/graphql";

async function defaultFetchJson(body, token, timeoutMs) {
  const response = await fetch(GRAPHQL_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new Error(`error-rate GraphQL query failed with HTTP ${response.status}`);
  }
  return readResponseJson(response);
}

function formatLine({ requests, errors, rate, verdict, attempt, attempts }) {
  return (
    `error-rate requests=${requests} errors=${errors} rate=${rate.toFixed(4)} ` +
    `verdict=${verdict} attempt=${attempt}/${attempts}`
  );
}

export async function runErrorRateGate(config, deps = {}) {
  const now = deps.now ?? (() => new Date());
  const sleep =
    deps.sleep ?? ((seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000)));
  const fetchJson =
    deps.fetchJson ?? ((body, timeoutMs) => defaultFetchJson(body, config.apiToken, timeoutMs));
  const log = deps.log ?? ((line) => console.log(line));
  const monotonicNow = deps.monotonicNow ?? (() => performance.now());
  const startedMs = monotonicNow();
  const deadlineMs =
    startedMs +
    (config.soakSeconds + (config.attempts - 1) * config.retrySeconds) * 1000 +
    config.attempts * 30_000;
  const expired = (attempts, lastVerdict) => {
    log(
      "::warning::error-rate observation budget expired; evidence is insufficient, not a rate pass",
    );
    return {
      code: lastVerdict === "insufficient" ? 0 : 1,
      attempts,
      requests: 0,
      errors: 0,
      rate: 0,
      verdict: "insufficient",
    };
  };

  if (config.fixturePayload !== undefined) {
    log(
      "::warning::error-rate gate is judging a rehearsal fixture " +
        "(ERROR_RATE_FIXTURE), not live Cloudflare analytics",
    );
  }

  if (config.windowStartIso !== undefined && config.windowStartIso !== "") {
    const boundaryMs = parseWindowStartIso(config.windowStartIso) + 1;
    let waitMs = boundaryMs - now().getTime();
    while (waitMs > 0) {
      const remainingMs = deadlineMs - monotonicNow();
      if (waitMs >= remainingMs) return expired(0);
      await sleep(waitMs / 1000);
      waitMs = boundaryMs - now().getTime();
    }
  }

  if (config.attempts === 1) {
    const observationMs = startedMs + config.soakSeconds * 1000;
    let waitMs = observationMs - monotonicNow();
    while (waitMs > 0) {
      const remainingMs = deadlineMs - monotonicNow();
      if (remainingMs <= 0) return expired(0);
      await sleep(Math.min(waitMs, remainingMs) / 1000);
      waitMs = observationMs - monotonicNow();
    }
  }

  let last = { requests: 0, errors: 0, rate: 0, verdict: "error" };
  for (let attempt = 1; attempt <= config.attempts; attempt += 1) {
    const until = now();
    const remainingMs = Math.floor(deadlineMs - monotonicNow());
    if (remainingMs <= 0) return expired(attempt - 1, last.verdict);
    try {
      const since = errorRateWindowSince({
        windowStartIso: config.windowStartIso,
        until,
        windowMinutes: config.windowMinutes,
      });
      const body = buildErrorRateQuery({
        accountId: config.accountId,
        scriptName: config.scriptName,
        versionId: config.versionId,
        sinceIso: since.toISOString(),
        untilIso: until.toISOString(),
      });
      const payload =
        config.fixturePayload ?? (await fetchJson(body, Math.min(30_000, remainingMs)));
      const sums = parseErrorRateResponse(payload, config.versionId);
      const { verdict, rate } = evaluateErrorRate({
        ...sums,
        threshold: config.threshold,
        minRequests: config.minRequests,
      });
      if (verdict !== "fail" && monotonicNow() >= deadlineMs) return expired(attempt);
      last = { ...sums, rate, verdict };
      log(formatLine({ ...last, attempt, attempts: config.attempts }));
      if (verdict === "fail") return { code: 1, attempts: attempt, ...last };
      if (verdict === "pass") return { code: 0, attempts: attempt, ...last };
    } catch (error) {
      last = { requests: 0, errors: 0, rate: 0, verdict: "error" };
      log(
        `error-rate verdict=error attempt=${attempt}/${config.attempts} ` +
          `detail=${error instanceof Error ? error.message : "unknown"}`,
      );
    }
    if (attempt < config.attempts) {
      const remainingMs = deadlineMs - monotonicNow();
      if (remainingMs <= 0) return expired(attempt, last.verdict);
      const retrySeconds = config.retrySeconds + (attempt === 1 ? config.soakSeconds : 0);
      if (retrySeconds > 0) await sleep(Math.min(retrySeconds, remainingMs / 1000));
    }
  }

  if (monotonicNow() >= deadlineMs) return expired(config.attempts, last.verdict);
  if (last.verdict === "insufficient") {
    log(
      "::warning::error-rate evidence is insufficient, not a measured rate pass; " +
        "continuing under the existing low-sample policy after the direct smoke gate",
    );
    return { code: 0, attempts: config.attempts, ...last };
  }
  return { code: 1, attempts: config.attempts, ...last };
}

function numberFromEnv(env, name, fallback, { integer = false, min = 0, max } = {}) {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (
    !Number.isFinite(value) ||
    value < min ||
    (max !== undefined && value > max) ||
    (integer && !Number.isSafeInteger(value))
  ) {
    const range = max === undefined ? `>= ${min}` : `between ${min} and ${max}`;
    throw new Error(`${name} must be ${integer ? "an integer" : "a number"} ${range}`);
  }
  return value;
}

export function configFromEnv(env) {
  const fixturePath = env.ERROR_RATE_FIXTURE || undefined;
  const apiToken = env.CLOUDFLARE_API_TOKEN || undefined;
  if (!fixturePath && !apiToken) {
    throw new Error("CLOUDFLARE_API_TOKEN is required unless ERROR_RATE_FIXTURE is set");
  }
  const accountId = env.CLOUDFLARE_ACCOUNT_ID ?? "";
  const scriptName = env.WORKER_NAME ?? "";
  const versionId = env.NEW_VERSION ?? "";
  assertErrorRateIdentifiers({ accountId, scriptName, versionId });
  const windowStartIso = env.ERROR_RATE_WINDOW_START || undefined;
  if (windowStartIso !== undefined) {
    try {
      parseWindowStartIso(windowStartIso);
    } catch (error) {
      throw new Error(`ERROR_RATE_WINDOW_START is invalid: ${error.message}`);
    }
  }
  return {
    accountId,
    scriptName,
    versionId,
    apiToken,
    fixturePayload: fixturePath ? JSON.parse(readFileSync(fixturePath, "utf8")) : undefined,
    threshold: numberFromEnv(env, "ERROR_RATE_THRESHOLD", 0.05, { max: 1 }),
    minRequests: numberFromEnv(env, "ERROR_RATE_MIN_REQUESTS", 20, { integer: true, min: 1 }),
    windowMinutes: numberFromEnv(env, "ERROR_RATE_WINDOW_MINUTES", 10, { integer: true, min: 1 }),
    windowStartIso,
    soakSeconds: numberFromEnv(env, "ERROR_RATE_SOAK_SECONDS", 60, { integer: true }),
    attempts: numberFromEnv(env, "ERROR_RATE_ATTEMPTS", 3, { integer: true, min: 1 }),
    retrySeconds: numberFromEnv(env, "ERROR_RATE_RETRY_SECONDS", 60, { integer: true }),
  };
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  try {
    const result = await runErrorRateGate(configFromEnv(process.env));
    process.exitCode = result.code;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
