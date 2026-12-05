import { readGitHubMetadataJson } from "./github-metadata-json.mjs";

// This client is for GitHub metadata only. Artifact bytes need a separate,
// bounded download path and must never provide a URL to this client.
const endpoint =
  /^(?:\/actions\/workflows\/ci\.yml|\/actions\/runs\/[1-9]\d*(?:\/attempts\/[1-9]\d*(?:\/jobs\?per_page=100&page=(?:[1-9]|10))?)?|\/actions\/artifacts\/[1-9]\d*|\/pulls\/[1-9]\d*)$/;

const attemptTimeoutMs = 10_000;
const maxAttempts = 2;
const unavailable = "route evidence refused: GitHub metadata unavailable";

// The warning carries a fixed failure class and an allowlisted path only. It
// never echoes a transport message, response body or credential.
const warnOnStderr = (line) => process.stderr.write(`${line}\n`);

const retryableStatus = (status) => status === 429 || (status >= 500 && status <= 599);
const statusClass = (status) =>
  Number.isSafeInteger(status) && status >= 100 && status <= 599 ? `HTTP ${status}` : "HTTP error";

// A timer abort, a network failure and a 5xx or 429 are the only transient
// classes. `redirect: "error"` rejects with a TypeError whose cause names the
// redirect, so that case is split out and never retried. Any other error from
// the request or the bounded JSON reader is a refusal, not a transient fault.
function classifyThrown(error, timedOut, fallback) {
  if (timedOut) return { failureClass: "timeout", retryable: true };
  // Every undici network failure carries a cause; a bare TypeError is a local
  // programming or header-validation fault and is never retried.
  if (error instanceof TypeError && error.cause) {
    return /redirect/i.test(String(error.cause.message))
      ? { failureClass: "redirect", retryable: false }
      : { failureClass: "transport", retryable: true };
  }
  return { failureClass: fallback, retryable: false };
}

// One GET under its own timer. Resolves to `{ value }` or `{ failureClass,
// retryable }`; it never rejects, so the caller owns the single failure message.
async function attemptMetadataRead(fetchImpl, url, headers) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, attemptTimeoutMs);
  let failure;
  try {
    let response;
    try {
      response = await fetchImpl(url, {
        headers,
        redirect: "error",
        signal: controller.signal,
      });
    } catch (error) {
      failure = classifyThrown(error, timedOut, "unexpected error");
      return failure;
    }
    try {
      if (!response.ok) {
        failure = {
          failureClass: statusClass(response.status),
          retryable: retryableStatus(response.status),
        };
        return failure;
      }
      return { value: await readGitHubMetadataJson(response.body) };
    } catch (error) {
      failure = classifyThrown(error, timedOut, "invalid response");
      return failure;
    }
  } finally {
    // Abort a refused attempt so a stalled body cannot outlive its refusal.
    if (failure) controller.abort();
    clearTimeout(timer);
  }
}

export function createRouteEvidenceRequest(
  repository,
  token,
  fetchImpl = fetch,
  warn = warnOnStderr,
) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) || typeof token !== "string" || !token)
    throw new Error("route evidence refused: invalid GitHub configuration");

  return async (path) => {
    if (typeof path !== "string" || !endpoint.test(path))
      throw new Error("route evidence refused: invalid GitHub metadata path");
    const url = `https://api.github.com/repos/${repository}${path}`;
    const headers = {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
    };
    for (let attempt = 1; ; attempt += 1) {
      const result = await attemptMetadataRead(fetchImpl, url, headers);
      if ("value" in result) return result.value;
      const retrying = result.retryable && attempt < maxAttempts;
      try {
        warn(
          `::warning title=Route evidence GitHub read failed::GET ${path} attempt ${attempt} of ${maxAttempts}: ${result.failureClass}${retrying ? "; retrying once" : ""}`,
        );
      } catch {
        // A broken diagnostics stream must not change the refusal or the retry.
      }
      if (!retrying) throw new Error(unavailable);
    }
  };
}
