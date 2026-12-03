#!/usr/bin/env node
// OWASP ZAP baseline gate (docs/zap-baseline.md).
//   node ci/zap-gate.mjs <report.json> [budget.json] [--format json|markdown]
// High is never exemptible. Budgets only ratchet down; raising one is its own PR.
// Only validated structured evidence decides the gate and one-rescan eligibility.
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { OPEN_LOBBY_EXAMPLE, PLANNER_PATH, planSquad } from "../src/timezone-planner.ts";
import {
  budgetBreaches,
  canonicalInteger,
  createVerdict,
  MAX_ALERTS,
  MAX_ERRORS,
  parseHttpUri,
  pluginIdentity,
  publicLabel,
  readJsonFile,
  validateBudget,
} from "./zap-verdict.mjs";

const RISK = { 3: "High", 2: "Medium", 1: "Low", 0: "Informational" };
const STAGING_ORIGIN = "https://next.togetherweown.com";
// Cover the staging scan job's 20-minute limit and the planner's five-minute cache.
const PLANNER_SCAN_WINDOW_MS = 25 * 60_000;
const MAX_PLANNER_QUERIES = 128;
const GAME_PAGE_PATH = /^\/games\/[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_GAME_PAGES = 64;
const MAX_GAME_PAGE_BYTES = 4 * 1024 * 1024;
const GAME_PAGE_TIMEOUT_MS = 15_000;
// ZAP 10099's SQL patterns (zaproxy/zap-extensions SourceCodeDisclosureScanRule,
// main@19d36261). ZAP reports only its first match per response, so the gate
// rescans the whole page for every SQL match before trusting that one.
const ZAP_SQL_PATTERNS = [
  /select\s+[a-z0-9., "'()*]+\s+from\s+[a-z0-9._, ]+/gis,
  /select\s+@@[a-z]+/gi,
  /insert\s+into\s+[a-z0-9._]+\s+values\s*\(/gi,
  /insert\s+into\s+[a-z0-9._]+\s*\([a-z0-9_, \t]+\)\s+values\s*\(/gi,
  /insert\s+[a-z0-9._]+\s+\(.+?\)\s+values\s*\(.+?\)/gis,
  /insert\s+[a-z0-9._]+\s+values\s*\(.+?\)/gis,
  /insert\s+[a-z0-9._]+\s+select\s+/gi,
  /update\s+[a-z0-9._]+\s+set\s+/gi,
  /update\s+[a-z0-9._]+\s+[a-z0-9_]+\s+set\s+/gi,
  /delete\s+from\s+[a-z0-9._]+(\s+where\s+)?/gi,
  /truncate\s+table\s+[a-z0-9._]+/gi,
  /create\s+database\s+[a-z0-9._]+/gi,
  /create\s+table\s+(if\s+not\s+exists\s+)?[a-z0-9._]+\s*\([^)]+\)/gi,
  /create\s+view\s+[a-z0-9._]+/gi,
  /create\s+index\s+[a-z0-9._]+\s+on\s+[a-z0-9._]+\s*\(/gi,
  /create\s+procedure\s+[a-z0-9._]+/gi,
  /create\s+function\s+[a-z0-9._]+/gi,
  /drop\s+database\s+[a-z0-9._]+/gi,
  /drop\s+table\s+[a-z0-9._]+/gi,
  /drop\s+view\s+[a-z0-9._]+/gi,
  /drop\s+index\s+[a-z0-9._]+/gi,
  /drop\s+procedure\s+[a-z0-9._]+/gi,
  /drop\s+function\s+[a-z0-9._]+/gi,
  /grant\s+[a-z]+\s+on\s+[a-z0-9._]+\s+to\s+/gi,
  /revoke\s+[a-z0-9 (),]+\s+on\s+/gi,
];
// Unrendered regions, where a paragraph-shaped string is not page markup.
const INERT =
  /<!--[\s\S]*?-->|<(script|style|template|textarea|title|noscript)\b[\s\S]*?<\/\1\s*>/gi;
const PARAGRAPH =
  /<p((?:\s+[^\s"'>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*>([^<]*)<\/p>/gi;
const ATTRIBUTE_NAME = /\s+([^\s"'>/=]+)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?/g;
const ENTITY = /&(?:#(\d+)|#x([\da-f]+)|(amp|lt|gt|quot|apos));/gi;
const NAMED = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decode(text) {
  return text
    .replace(ENTITY, (entity, dec, hex, name) => {
      if (name) return NAMED[name.toLowerCase()];
      const code = Number.parseInt(dec ?? hex, dec ? 10 : 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : entity;
    })
    .replace(/\\(["\\/])/g, "$1");
}

// A 10099 instance the gate may check against the page's description text:
// a plain staging GET of /games/<slug> with non-empty evidence.
function gamePageUri(instance) {
  const uri = parseHttpUri(instance.uri);
  return uri &&
    uri.origin === STAGING_ORIGIN &&
    GAME_PAGE_PATH.test(uri.pathname) &&
    `${uri.origin}${uri.pathname}` === instance.uri &&
    instance.method === "GET" &&
    typeof instance.evidence === "string" &&
    instance.evidence.trim() !== ""
    ? instance.uri
    : null;
}

// The decoded text of the page's single data-game-description paragraph, or
// null when the page has none, several, or any SQL match outside that text.
function pageDescription(html) {
  const visible = html.replace(INERT, " ");
  const found = [...visible.matchAll(PARAGRAPH)].filter(([, attrs]) =>
    [...attrs.matchAll(ATTRIBUTE_NAME)].some(([, name]) => name === "data-game-description"),
  );
  if (found.length !== 1) return null;
  const text = decode(found[0][2]);
  for (const pattern of ZAP_SQL_PATTERNS) {
    for (const [match] of html.matchAll(pattern)) {
      if (!text.includes(decode(match))) return null;
    }
  }
  return text;
}

function gameDescriptionText(instance, gamePages) {
  const uri = gamePageUri(instance);
  const page = uri && gamePages.get(uri);
  if (page?.status !== 200 || typeof page.html !== "string") return false;
  page.description ??= pageDescription(page.html);
  return page.description !== null && page.description.includes(decode(instance.evidence));
}

async function readCapped(res) {
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_GAME_PAGE_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

// Fetch each staging game page a 10099 instance names, so summarize() can
// require a 200 response whose escaped description holds the evidence.
// Failures leave the page out, which keeps its instances counted.
export async function fetchGamePages(report, budget, fetchImpl = fetch) {
  const pages = new Map();
  const scoped = budget?.ignore?.some?.(
    (entry) => entry?.gameDescription === true && pluginIdentity(entry.pluginId) === "10099",
  );
  if (!scoped || !Array.isArray(report?.site)) return pages;
  const uris = new Set();
  for (const site of report.site.slice(0, MAX_ALERTS)) {
    for (const alert of Array.isArray(site?.alerts) ? site.alerts.slice(0, MAX_ALERTS) : []) {
      if (pluginIdentity(alert?.pluginid ?? alert?.alertRef) !== "10099") continue;
      for (const instance of Array.isArray(alert.instances) ? alert.instances : []) {
        const uri = instance && typeof instance === "object" && gamePageUri(instance);
        if (uri && uris.size < MAX_GAME_PAGES) uris.add(uri);
      }
    }
  }
  await Promise.all(
    [...uris].map(async (uri) => {
      try {
        const res = await fetchImpl(uri, {
          redirect: "manual",
          signal: AbortSignal.timeout(GAME_PAGE_TIMEOUT_MS),
        });
        const html = await readCapped(res);
        if (html !== null) pages.set(uri, { status: res.status, html });
      } catch {
        // Unverified: the instance stays counted.
      }
    }),
  );
  return pages;
}

function publicPlannerTimestamp(instance, uri, cache, observedAt) {
  if (
    uri.origin !== STAGING_ORIGIN ||
    uri.pathname !== PLANNER_PATH ||
    uri.hash ||
    instance.method !== "GET" ||
    instance.param !== "" ||
    typeof instance.evidence !== "string" ||
    !/^[1-2]\d{9}$/.test(instance.evidence)
  ) {
    return false;
  }
  const timestamp = Number(instance.evidence) * 1000;
  if (timestamp === OPEN_LOBBY_EXAMPLE.at) return true;
  let times = cache.get(uri.search);
  if (!times) {
    if (cache.size >= MAX_PLANNER_QUERIES) return false;
    times = new Set(
      [observedAt, observedAt - PLANNER_SCAN_WINDOW_MS].flatMap((now) =>
        planSquad(uri.searchParams, now).slots.map(({ at }) => at),
      ),
    );
    cache.set(uri.search, times);
  }
  return times.has(timestamp);
}

export function summarize(report, budget, { gamePages = new Map() } = {}) {
  const failures = [];
  const errors = [];
  const alerts = [];
  const plannerTimes = new Map();
  const observedAt = Date.now();
  let siteCount = 0;
  let errorsTruncated = false;
  const fail = (code, message, site_index, alert_index) => {
    if (errors.length >= MAX_ERRORS) {
      errorsTruncated = true;
      return;
    }
    errors.push({ code, ...(site_index === undefined ? {} : { site_index, alert_index }) });
    failures.push(message);
  };
  const finish = () => {
    const result = createVerdict(alerts, errors, budget);
    if (result.counts[3]) {
      failures.push(`${result.counts[3]} High alert type(s); High is never allowed`);
    }
    for (const { risk, key, max } of budgetBreaches(result.counts, budget)) {
      failures.push(`${result.counts[risk]} ${RISK[risk]} alert type(s) > budget ${key}=${max}`);
    }
    return {
      ...result,
      failures,
      siteCount,
      errors_truncated: errorsTruncated,
      evidence_complete: errors.length === 0,
    };
  };
  const ignoreByPlugin = validateBudget(budget, fail);
  if (
    !report ||
    typeof report !== "object" ||
    Array.isArray(report) ||
    !Array.isArray(report.site) ||
    report.site.length > MAX_ALERTS
  ) {
    fail("invalid_report", "invalid scan evidence: report must hold a bounded site array");
    return finish();
  }
  siteCount = report.site.length;
  let seen = 0;
  for (let si = 0; si < report.site.length; si++) {
    const site = report.site[si];
    if (!site || typeof site !== "object" || Array.isArray(site) || !Array.isArray(site.alerts)) {
      fail("invalid_site", `invalid scan evidence: site[${si}] must hold an alerts array`, si);
      continue;
    }
    seen += site.alerts.length;
    if (seen > MAX_ALERTS) {
      fail("evidence_limit", `invalid scan evidence: site[${si}] exceeds the alert limit`, si);
      break;
    }
    for (let ai = 0; ai < site.alerts.length; ai++) {
      const alert = site.alerts[ai];
      const invalid = (code, detail) =>
        fail(code, `invalid scan evidence: site[${si}] alerts[${ai}] ${detail}`, si, ai);
      if (!alert || typeof alert !== "object" || Array.isArray(alert)) {
        invalid("invalid_alert", "is malformed");
        continue;
      }
      const pluginId = pluginIdentity(
        alert.pluginid === undefined ? alert.alertRef : alert.pluginid,
      );
      if (pluginId === null) {
        invalid("invalid_identity", "needs a canonical plugin identity");
        continue;
      }
      const risk = canonicalInteger(alert.riskcode);
      if (risk === null || risk > 3) {
        invalid("invalid_risk", "has an unknown risk code");
        continue;
      }
      if (alert.instances !== undefined && !Array.isArray(alert.instances)) {
        invalid("invalid_instances", "has malformed instances");
        continue;
      }
      const instances = alert.instances;
      if (
        instances &&
        instances.some((inst) => !inst || typeof inst !== "object" || Array.isArray(inst))
      ) {
        invalid("invalid_instances", "has malformed instances");
        continue;
      }
      const count = canonicalInteger(alert.count);
      if (count === null) {
        invalid("invalid_count", "needs a declared safe integer count");
        continue;
      }
      const row = {
        alert_id: `zap-${pluginId}`,
        plugin_id: pluginId,
        pluginId, // Existing programmatic summarizer consumers.
        name: publicLabel(pluginId),
        risk,
        count,
      };
      // High alerts are never ignorable: scoped or unscoped ignores do not apply.
      if (risk === 3) {
        alerts.push(row);
        continue;
      }
      const entries = ignoreByPlugin.get(pluginId) ?? [];
      if (
        entries.some(
          (entry) =>
            !entry.uriPrefix &&
            !entry.getUri &&
            !entry.publicPlannerTimestamps &&
            !entry.gameDescription,
        )
      )
        continue;
      // Preserve the same-origin, pathname and complete declared-count proofs.
      if (entries.length > 0 && instances?.length > 0) {
        if (count !== instances.length) {
          invalid(
            "incomplete_instances",
            "needs a complete declared instance count for scoped exemption",
          );
          continue;
        }
        const siteUri = parseHttpUri(site["@name"]);
        const remaining = instances.filter((instance) => {
          const uri = parseHttpUri(instance.uri);
          return !(
            siteUri &&
            uri &&
            uri.origin === siteUri.origin &&
            entries.some((entry) => {
              if (entry.getUri)
                return (
                  instance.method === "GET" &&
                  instance.uri === entry.getUri &&
                  (entry.evidence === undefined || instance.evidence === entry.evidence)
                );
              if (entry.gameDescription) return gameDescriptionText(instance, gamePages);
              if (entry.publicPlannerTimestamps)
                return (
                  risk === 1 && publicPlannerTimestamp(instance, uri, plannerTimes, observedAt)
                );
              return uri.pathname.startsWith(entry.uriPrefix);
            })
          );
        });
        if (remaining.length === 0) continue;
        alerts.push({ ...row, count: remaining.length });
        continue;
      }
      alerts.push(row);
    }
  }
  return finish();
}

export function markdown({
  alerts,
  counts,
  failures,
  siteCount,
  evidence_complete,
  errors_truncated,
}) {
  const rows = [...alerts]
    .sort((a, b) => b.risk - a.risk || a.plugin_id.localeCompare(b.plugin_id))
    .slice(0, 25)
    .map((a) => `| ${RISK[a.risk]} | ${a.plugin_id} | ${a.name} | ${a.count} |`);
  return [
    "## ZAP baseline (staging, passive)",
    "",
    `High ${counts[3]} · Medium ${counts[2]} · Low ${counts[1]} · Info ${counts[0]} (alert types)`,
    `Scanned ${siteCount} site(s)`,
    ...(evidence_complete === false
      ? ["Evidence incomplete: counts cover validated rows only."]
      : []),
    "",
    failures.length ? `**FAIL:** ${failures.slice(0, 10).join("; ")}` : "**PASS**",
    ...(failures.length > 10 || errors_truncated
      ? ["Additional fixed diagnostics omitted; consult the JSON verdict."]
      : []),
    "",
    "| Risk | Plugin | Alert | Instances |",
    "| --- | --- | --- | --- |",
    ...rows,
    ...(alerts.length > 25 ? ["Additional alert rows omitted; consult the JSON verdict."] : []),
    "",
  ].join("\n");
}

function publicVerdict(result) {
  const { failures: _failures, siteCount, alerts, ...rest } = result;
  return {
    ...rest,
    site_count: siteCount,
    alerts: alerts.map(({ pluginId: _pluginId, ...row }) => row),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const paths = [];
  let format = "markdown";
  let seenFormat = false;
  let invalidArgs = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--format" && !seenFormat) {
      seenFormat = true;
      format = args[++i];
      if (!["json", "markdown"].includes(format)) invalidArgs = true;
    } else if (args[i].startsWith("-")) {
      invalidArgs = true;
    } else {
      paths.push(args[i]);
    }
  }
  let result;
  let exit;
  if (invalidArgs || paths.length < 1 || paths.length > 2) {
    result = {
      ...summarize({ site: [] }, { maxMedium: null, maxLow: null }),
      verdict: "FAIL",
      retryable: false,
      error_code: "invalid_arguments",
      next_action: "check_usage",
      errors: [{ code: "invalid_arguments" }],
      failures: [
        "usage: node ci/zap-gate.mjs <report.json> [budget.json] [--format json|markdown]",
      ],
    };
    exit = 2;
  } else {
    let report;
    let budget;
    try {
      report = readJsonFile(paths[0]);
      budget = readJsonFile(paths[1] ?? "ci/zap-budget.json");
      result = summarize(report, budget, { gamePages: await fetchGamePages(report, budget) });
    } catch {
      result = summarize(null, { maxMedium: null, maxLow: null });
    }
    exit = result.verdict === "PASS" ? 0 : 1;
  }
  let md = markdown(result);
  if (process.env.GITHUB_STEP_SUMMARY) {
    try {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
    } catch {
      if (exit !== 2) {
        // Rebuild from named fields instead of `...result`: a self-spread
        // rebinds the same keys here, but the static timeout-ledger check
        // cannot resolve a variable spread into its own rebinding.
        const prior = result;
        result = {
          ...createVerdict(
            prior.alerts,
            [...prior.errors.slice(0, MAX_ERRORS - 1), { code: "summary_unavailable" }],
            null,
          ),
          failures: [...prior.failures, "invalid scan evidence: summary output unavailable"],
          siteCount: prior.siteCount,
          errors_truncated: prior.errors_truncated,
          evidence_complete: false,
        };
        md = markdown(result);
        exit = 1;
      }
      console.error("ZAP summary unavailable; repair the summary destination before continuing.");
    }
  }
  const jsonRequested =
    format === "json" || args.some((arg, i) => arg === "--format" && args[i + 1] === "json");
  console.log(jsonRequested ? JSON.stringify(publicVerdict(result)) : md);
  // Let asynchronous pipe writes drain before preserving the gate's exit status.
  process.exitCode = exit;
}
