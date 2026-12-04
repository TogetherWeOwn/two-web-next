#!/usr/bin/env node
// Real-user Core Web Vitals gate (docs/rum-web-vitals.md). Reads the last 24 h of
// Cloudflare Web Analytics (RUM) for the production site via the GraphQL
// Analytics API and fails when a p75 exceeds its budget in ci/rum-budget.json.
// Needs a READ-ONLY token (Account Analytics: Read) in CF_ANALYTICS_READ_TOKEN
// plus the repo variables CF_RUM_ACCOUNT_ID and CF_RUM_SITE_TAG. The production
// workflow uses --require-collection: missing config or too few samples fails
// collection health separately from a metric breach. Default runs are diagnostic.
import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const aggregateQuery = (
  fields,
) => `query ($account: String!, $site: String!, $since: Time!, $until: Time!) {
  viewer { accounts(filter: { accountTag: $account }) {
    rumWebVitalsEventsAdaptiveGroups(limit: 1, filter: { siteTag: $site, datetime_geq: $since, datetime_lt: $until }) {
      ${fields}
    }
  } }
}`;
const QUERY_COUNTS = aggregateQuery("count");
const QUERY = aggregateQuery(
  "count\n      quantiles { largestContentfulPaintP75 cumulativeLayoutShiftP75 interactionToNextPaintP75 }",
);

const REPORT_SITES = [
  ["status.togetherweown.com", "CF_RUM_STATUS_SITE_TAG"],
  ["webmail.two.gg", "CF_RUM_WEBMAIL_SITE_TAG"],
];

// One total deadline for headers and body, even when the transport ignores abort.
export const RUM_TRANSPORT_TIMEOUT_MS = 10_000;
// Limit decoded response bytes before JSON parsing; the query returns at most one group.
export const RUM_MAX_RESPONSE_BYTES = 64 * 1024;
// Cloudflare GraphQL's default rate window; never retry early to fit the job.
export const RUM_RATE_LIMIT_COOLDOWN_MS = 300_000;
export const RUM_MAX_RATE_LIMIT_WAIT_MS = 300_000;

const DEFAULT_MIN_SAMPLES = 50;
const P75_FIELDS = [
  "largestContentfulPaintP75",
  "cumulativeLayoutShiftP75",
  "interactionToNextPaintP75",
];

export function evaluate(quantiles, budget, count) {
  // Cloudflare returns LCP/INP p75 in microseconds (CLS is unitless) and a
  // negative value means N/A (no data for that metric that day).
  const microsToMs = (v) => (typeof v === "number" && v >= 0 ? v / 1000 : null);
  const unitless = (v) => (typeof v === "number" && v >= 0 ? v : null);
  const metrics = [
    ["LCP p75 (ms)", microsToMs(quantiles?.largestContentfulPaintP75), budget.lcpMs],
    ["CLS p75", unitless(quantiles?.cumulativeLayoutShiftP75), budget.cls],
    ["INP p75 (ms)", microsToMs(quantiles?.interactionToNextPaintP75), budget.inpMs],
  ];
  const minSamples = budget.minSamples ?? DEFAULT_MIN_SAMPLES;
  const rows = metrics.map(([name, value, max]) => ({
    name,
    value,
    max,
    ok: value === null || count < minSamples || value <= max,
  }));
  return { rows, enoughData: count >= minSamples, failed: rows.filter((r) => !r.ok) };
}

function invalid(reason) {
  throw new Error(`Response invalid: ${reason}`);
}

// Broken data is distinct from a valid empty result.
function admitRumGroup(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    invalid("empty response");
  }
  const data = body.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    invalid("missing data");
  }
  const viewer = data.viewer;
  if (!viewer || typeof viewer !== "object" || Array.isArray(viewer)) {
    invalid("missing viewer");
  }
  const accounts = viewer.accounts;
  if (!Array.isArray(accounts) || accounts.length === 0) {
    invalid("malformed accounts");
  }
  const account = accounts[0];
  if (!account || typeof account !== "object" || Array.isArray(account)) {
    invalid("malformed accounts");
  }
  const groups = account.rumWebVitalsEventsAdaptiveGroups;
  if (!Array.isArray(groups)) {
    invalid("malformed groups");
  }
  if (groups.length === 0) {
    return { count: 0 };
  }
  const group = groups[0];
  if (!group || typeof group !== "object" || Array.isArray(group)) {
    invalid("malformed groups");
  }
  if (!Number.isInteger(group.count) || group.count < 0) {
    invalid("invalid count");
  }
  return group;
}

export function admitRumResponse(body, minSamples = DEFAULT_MIN_SAMPLES) {
  const group = admitRumGroup(body);
  const quantiles = group.quantiles;
  if (
    quantiles !== undefined &&
    quantiles !== null &&
    (typeof quantiles !== "object" || Array.isArray(quantiles))
  ) {
    invalid("malformed quantiles");
  }
  const budgetEnforced = group.count > 0 && group.count >= minSamples;
  if (budgetEnforced && !P75_FIELDS.every((field) => Number.isFinite(quantiles?.[field]))) {
    invalid("malformed quantiles");
  }
  return { count: group.count, quantiles };
}

function tableLines(rows, enoughData) {
  return [
    "| Metric | p75 | Budget | Verdict |",
    "| --- | --- | --- | --- |",
    ...rows.map((r) => {
      const verdict =
        r.value === null ? "unavailable" : !enoughData ? "not evaluated" : r.ok ? "ok" : "**over**";
      return `| ${r.name} | ${r.value ?? "n/a"} | ${r.max} | ${verdict} |`;
    }),
  ];
}

function cancelBody(target) {
  try {
    // Cleanup must never hold settlement hostage or surface a late rejection.
    void Promise.resolve(target?.cancel()).catch(() => undefined);
  } catch {
    // A throwing disposal is also best-effort; the classified outcome is unchanged.
  }
}

async function queryRum(fetchImpl, options, timeoutMs, maxResponseBytes) {
  const controller = new AbortController();
  let res;
  let reader;
  let stopped = false;
  let timer;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ kind: "timeout" }), timeoutMs);
  });
  // Transport work never emits: only the winner below may reach the summary path.
  const transport = (async () => {
    try {
      res = await fetchImpl("https://api.cloudflare.com/client/v4/graphql", {
        ...options,
        signal: controller.signal,
      });
    } catch {
      return { kind: "query-failed" };
    }
    if (stopped) {
      // Headers may arrive after the deadline when an injected fetch ignores abort.
      cancelBody(res?.body);
      return { kind: "timeout" };
    }
    let body;
    let bodyComplete = false;
    let jsonFailed = false;
    try {
      reader = res.body.getReader();
      const bytes = new Uint8Array(maxResponseBytes);
      let length = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (stopped) return { kind: "timeout" };
        if (done) break;
        if (value.byteLength > maxResponseBytes - length) {
          return { kind: "response-too-large" };
        }
        bytes.set(value, length);
        length += value.byteLength;
      }
      bodyComplete = true;
      body = JSON.parse(new TextDecoder().decode(bytes.subarray(0, length)));
    } catch {
      jsonFailed = true;
    }
    return { res, body, jsonFailed, bodyComplete };
  })();
  let result;
  try {
    // Promise.race observes late transport failures as well as timely completion.
    result = await Promise.race([transport, deadline]);
    return result;
  } finally {
    stopped = true;
    clearTimeout(timer);
    if (result?.kind || result?.jsonFailed) {
      controller.abort();
      cancelBody(reader ?? res?.body);
    }
    try {
      reader?.releaseLock();
    } catch {
      // An uncooperative reader cannot delay or replace the settled outcome.
    }
  }
}

function requestRum({
  token,
  account,
  site,
  until,
  query,
  fetchImpl,
  timeoutMs,
  maxResponseBytes,
}) {
  const since = new Date(until.getTime() - 24 * 3600 * 1000);
  return queryRum(
    fetchImpl,
    {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        query,
        variables: { account, site, since: since.toISOString(), until: until.toISOString() },
      }),
    },
    timeoutMs,
    maxResponseBytes,
  );
}

function emitSummary(md) {
  console.log(md);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${md}\n`);
}

function httpDateMs(header) {
  let canonical = header;
  const rfc850 =
    /^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-([A-Z][a-z]{2})-(\d{2}) (\d{2}:\d{2}:\d{2}) GMT$/.exec(
      header,
    );
  const asctime =
    /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun) ([A-Z][a-z]{2}) (\d{2}| [1-9]) (\d{2}:\d{2}:\d{2}) (\d{4})$/.exec(
      header,
    );
  if (rfc850) {
    const [, weekday, day, month, shortYear, time] = rfc850;
    const latest = new Date();
    latest.setUTCFullYear(latest.getUTCFullYear() + 50);
    let year = Math.floor(latest.getUTCFullYear() / 100) * 100 + Number(shortYear);
    // HTTP's obsolete two-digit year means the most recent past century if >50 years ahead.
    if (new Date(`${day} ${month} ${year} ${time} GMT`).getTime() > latest.getTime()) year -= 100;
    canonical = `${weekday.slice(0, 3)}, ${day} ${month} ${year} ${time} GMT`;
  } else if (asctime) {
    const [, weekday, month, day, time, year] = asctime;
    canonical = `${weekday}, ${day.trim().padStart(2, "0")} ${month} ${year} ${time} GMT`;
  }
  if (
    !/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(
      canonical,
    )
  )
    return NaN;
  const date = new Date(canonical);
  // Round-trip rejects normalized invalid dates as well as arbitrary numeric fragments.
  return date.toUTCString() === canonical ? date.getTime() : NaN;
}

function rateLimitWaitMs(header) {
  let wait = RUM_RATE_LIMIT_COOLDOWN_MS;
  if (typeof header === "string" && /^\d+$/.test(header)) {
    // Overflow is excessive, not malformed: do not fall back to an earlier retry.
    wait = Number(header) * 1000;
  } else if (typeof header === "string") {
    const remaining = httpDateMs(header) - Date.now();
    if (remaining > 0) wait = remaining;
  }
  if (wait > RUM_MAX_RATE_LIMIT_WAIT_MS) return null;
  return Math.max(1000, wait);
}

// Summaries are bounded fixed-shape strings: no provider payloads, credentials or identity.
export async function runRumCheck({
  env = process.env,
  fetchImpl = fetch,
  budget,
  onSummary,
  timeoutMs = RUM_TRANSPORT_TIMEOUT_MS,
  maxResponseBytes = RUM_MAX_RESPONSE_BYTES,
  until = new Date(),
  requireCollection = false,
} = {}) {
  const { CF_ANALYTICS_READ_TOKEN: token, CF_RUM_ACCOUNT_ID: account, CF_RUM_SITE_TAG: site } = env;
  const emit = onSummary ?? emitSummary;
  const finish = (result, collectionHealth, metricVerdict = "not-evaluated") => {
    const summary = `${result.summary}\n\nCollection health: **${collectionHealth}** (${requireCollection ? "required" : "diagnostic"}).\nMetric verdict: **${metricVerdict}**.`;
    emit(summary);
    return { ...result, summary, collectionHealth, metricVerdict };
  };
  if (!token || !account || !site) {
    const summary =
      "## Real-user Web Vitals\n\nNot configured (needs secret CF_ANALYTICS_READ_TOKEN and variables CF_RUM_ACCOUNT_ID, CF_RUM_SITE_TAG). Budgets not evaluated.";
    return finish({ code: requireCollection ? 2 : 0, kind: "skipped", summary }, "not-configured");
  }
  const resolvedBudget = budget ?? JSON.parse(readFileSync("ci/rum-budget.json", "utf8"));
  const result = await requestRum({
    token,
    account,
    site,
    until,
    query: QUERY,
    fetchImpl,
    timeoutMs,
    maxResponseBytes,
  });
  if (result.kind) {
    const reason = {
      timeout: "Query timed out.",
      "response-too-large": "Response too large.",
      "query-failed": "Query failed (network error).",
    }[result.kind];
    const summary = `## Real-user Web Vitals\n\n${reason} Budgets not evaluated.`;
    return finish({ code: 1, kind: result.kind, summary }, "unavailable");
  }
  const { res, body, jsonFailed } = result;
  const errorCount = Array.isArray(body?.errors) ? body.errors.length : 0;
  if (!res.ok || errorCount > 0) {
    // Provider error text is omitted on purpose; a non-JSON gateway page keeps its HTTP status.
    const summary = `## Real-user Web Vitals\n\nQuery failed (HTTP ${res.status}, ${errorCount} GraphQL error(s)). Budgets not evaluated.`;
    const retryWait =
      res.status === 429 && result.bodyComplete
        ? rateLimitWaitMs(res.headers.get("retry-after"))
        : null;
    return finish(
      {
        code: 1,
        kind: "query-failed",
        summary,
        ...(retryWait === null ? {} : { rateLimitWaitMs: retryWait }),
      },
      "unavailable",
    );
  }
  if (jsonFailed) {
    const summary =
      "## Real-user Web Vitals\n\nResponse invalid: invalid JSON. Expected GraphQL data.viewer.accounts[0].rumWebVitalsEventsAdaptiveGroups[0] with a non-negative integer count. Budgets not evaluated.";
    return finish({ code: 1, kind: "invalid-response", summary }, "invalid-response");
  }
  let admitted;
  try {
    admitted = admitRumResponse(body, resolvedBudget.minSamples ?? DEFAULT_MIN_SAMPLES);
  } catch (err) {
    const reason = String(err?.message ?? "Response invalid").replace(/^Response invalid:\s*/, "");
    const summary = `## Real-user Web Vitals\n\nResponse invalid: ${reason.slice(0, 120)}. Expected GraphQL data.viewer.accounts[0].rumWebVitalsEventsAdaptiveGroups[0] with a non-negative integer count. Budgets not evaluated.`;
    return finish({ code: 1, kind: "invalid-response", summary }, "invalid-response");
  }
  const { rows, enoughData, failed } = evaluate(admitted.quantiles, resolvedBudget, admitted.count);
  const summary = [
    "## Real-user Web Vitals (production, last 24 h)",
    "",
    `${admitted.count} sample(s)${enoughData ? "" : ` — below minSamples=${resolvedBudget.minSamples ?? DEFAULT_MIN_SAMPLES}, budgets not enforced`}`,
    "",
    ...tableLines(rows, enoughData),
  ].join("\n");
  if (!enoughData) {
    return finish(
      { code: requireCollection ? 2 : 0, kind: "insufficient", summary },
      "insufficient",
    );
  }
  const unavailable = rows.filter((row) => row.value === null).length;
  if (failed.length) {
    return finish(
      { code: 1, kind: "over-budget", summary },
      "healthy",
      unavailable ? "over-budget (partial)" : "over-budget",
    );
  }
  return finish(
    { code: 0, kind: "pass", summary },
    "healthy",
    unavailable === rows.length ? "unavailable" : unavailable > 0 ? "partial" : "pass",
  );
}

// Exactly one cooldown and one retry; the second outcome is never converted to success.
export async function runRumCheckWithRateLimitRetry(options = {}) {
  const pinned = {
    ...options,
    env: { ...(options.env ?? process.env) },
    until: new Date(options.until ?? new Date()),
    onSummary: options.onSummary ?? emitSummary,
  };
  const first = await runRumCheck(pinned);
  if (first.kind !== "query-failed" || first.rateLimitWaitMs === undefined) return first;
  pinned.onSummary(
    `## Real-user Web Vitals\n\nHTTP 429 rate limit: cooldown ${first.rateLimitWaitMs} ms before one retry. Budgets not evaluated yet.`,
  );
  await new Promise((resolve) => setTimeout(resolve, first.rateLimitWaitMs));
  return runRumCheck(pinned);
}

async function reportHostCollection(env, until) {
  const { CF_ANALYTICS_READ_TOKEN: token, CF_RUM_ACCOUNT_ID: account, CF_RUM_SITE_TAG: apex } = env;
  const sites = REPORT_SITES.map(([host, variable]) => ({ host, site: env[variable]?.trim() }));
  const { minSamples = DEFAULT_MIN_SAMPLES } = JSON.parse(
    readFileSync("ci/rum-budget.json", "utf8"),
  );
  // The apex query has finished, including any rate-limit retry. Each supplemental site gets one bounded attempt.
  const rows = await Promise.all(
    sites.map(async ({ host, site }) => {
      if (!site) return `| ${host} | **not-configured** | — | Missing site tag |`;
      if (
        site === apex?.trim() ||
        sites.some((other) => other.host !== host && other.site === site)
      ) {
        return `| ${host} | **unavailable** | — | Site tag must be distinct |`;
      }
      if (!token || !account)
        return `| ${host} | **unavailable** | — | Missing account configuration |`;
      const result = await requestRum({
        token,
        account,
        site,
        until,
        query: QUERY_COUNTS,
        fetchImpl: fetch,
        timeoutMs: RUM_TRANSPORT_TIMEOUT_MS,
        maxResponseBytes: RUM_MAX_RESPONSE_BYTES,
      });
      const errors = result.body?.errors;
      if (
        result.kind ||
        !result.res.ok ||
        result.jsonFailed ||
        (errors !== undefined && (!Array.isArray(errors) || errors.length > 0))
      ) {
        return `| ${host} | **unavailable** | — | Analytics query failed |`;
      }
      let count;
      try {
        ({ count } = admitRumGroup(result.body));
      } catch {
        return `| ${host} | **unavailable** | — | Invalid analytics response |`;
      }
      const health = count < minSamples ? "insufficient" : "healthy";
      return `| ${host} | **${health}** | ${count} | — |`;
    }),
  );
  emitSummary(
    [
      "## Supplemental collection health (production, last 24 h)",
      "",
      `Healthy requires at least ${minSamples} samples. The apex verdict determines the job outcome.`,
      "",
      "| Host | Collection health | Samples | Detail |",
      "| --- | --- | ---: | --- |",
      ...rows,
    ].join("\n"),
  );
}

async function main() {
  const args = process.argv.slice(2);
  if (args.some((arg) => !["--require-collection", "--report-host-collection"].includes(arg))) {
    console.error("Usage: node ci/rum-check.mjs [--require-collection] [--report-host-collection]");
    return 2;
  }
  const until = new Date();
  const env = { ...process.env };
  const { code } = await runRumCheckWithRateLimitRetry({
    env,
    until,
    requireCollection: args.includes("--require-collection"),
  });
  if (args.includes("--report-host-collection")) await reportHostCollection(env, until);
  return code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(await main());
}
