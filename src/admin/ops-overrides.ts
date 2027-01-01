import { type Context } from "../http/context";
import { discordFetch } from "../discord-http";
import type { Env } from "../env";
import { qaTokenMatches } from "../qa";
import { renderSitePage } from "../site-page";
import { clientKey } from "../throttle";

type Vars = { Bindings: Env };
type OpsRecord = {
  epoch: number;
  overrides: Record<string, string>;
  baseline: Record<string, string>;
  enforcement: string;
};

const MAX_OVERRIDE_VALUE = 4096;
const MAX_BASELINE_VALUE = 5120;

function stringMap(value: unknown, maxValue: number): value is Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  return (
    entries.length <= 256 &&
    entries.every(
      ([key, entry]) =>
        key.length > 0 &&
        key.length <= 128 &&
        typeof entry === "string" &&
        entry.length <= maxValue,
    )
  );
}

function recordFrom(value: unknown): OpsRecord | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (
    !Number.isSafeInteger(row.epoch) ||
    (row.epoch as number) < 0 ||
    !stringMap(row.overrides, MAX_OVERRIDE_VALUE) ||
    !stringMap(row.baseline, MAX_BASELINE_VALUE) ||
    typeof row.enforcement !== "string" ||
    !row.enforcement.length ||
    row.enforcement.length > 128
  )
    return null;
  return {
    epoch: row.epoch as number,
    overrides: row.overrides,
    baseline: row.baseline,
    enforcement: row.enforcement,
  };
}

async function readRecord(env: Env): Promise<OpsRecord | null> {
  try {
    const endpoint = new URL(env.BOT_ENDPOINT_URL ?? "");
    if (
      endpoint.protocol !== "https:" ||
      !endpoint.hostname ||
      endpoint.username ||
      endpoint.password ||
      endpoint.search ||
      endpoint.hash
    )
      return null;
    const response = await discordFetch(new URL("/ops/config", endpoint).href, {
      method: "GET",
      redirect: "manual",
      headers: { authorization: `Bearer ${env.OPS_CONTROL_TOKEN}`, accept: "application/json" },
    });
    if (response.status !== 200) return null;
    return recordFrom(await response.json());
  } catch {
    return null;
  }
}

const MS_PER_ATTEMPT = 1000;
const ATTEMPT_CAPACITY_MS = 10 * MS_PER_ATTEMPT;
const MAX_CLIENTS = 1024;
const attempts = new Map<string, { creditMs: number; at: number }>();

function takeAttempt(client: string, now = Date.now()): number {
  const prior = attempts.get(client);
  const creditMs = prior
    ? Math.min(ATTEMPT_CAPACITY_MS, prior.creditMs + Math.max(0, now - prior.at))
    : ATTEMPT_CAPACITY_MS;
  attempts.delete(client);
  if (attempts.size >= MAX_CLIENTS) attempts.delete(attempts.keys().next().value as string);
  const allowed = creditMs >= MS_PER_ATTEMPT;
  attempts.set(client, { creditMs: allowed ? creditMs - MS_PER_ATTEMPT : creditMs, at: now });
  return allowed ? 0 : Math.ceil((MS_PER_ATTEMPT - creditMs) / 1000);
}

function refundAttempt(client: string): void {
  const bucket = attempts.get(client);
  if (bucket) bucket.creditMs = Math.min(ATTEMPT_CAPACITY_MS, bucket.creditMs + MS_PER_ATTEMPT);
}

const INVISIBLE = /[\u007f-\u009f\u00ad\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2069\ufeff]/g;

function quoted(value: string): string {
  return JSON.stringify(value).replace(
    INVISIBLE,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

export interface OpsOverridesPanel {
  observedAt: string;
  /** Null when the bot gave no readable record. Values are quoted for display. */
  record: {
    epoch: number;
    enforcement: string;
    settings: { name: string; override: string | null; baseline: string | null }[];
  } | null;
}

function panelFor(record: OpsRecord | null): OpsOverridesPanel {
  const observedAt = new Date().toISOString();
  if (!record) return { observedAt, record };
  const { epoch, enforcement, overrides, baseline } = record;
  const stored = (map: Record<string, string>, name: string) =>
    Object.hasOwn(map, name) ? quoted(map[name] as string) : null;
  const settings = Object.keys({ ...baseline, ...overrides })
    .sort()
    .map((name) => ({
      name,
      override: stored(overrides, name),
      baseline: stored(baseline, name),
    }));
  return { observedAt, record: { epoch, enforcement, settings } };
}

export function opsOverridesMethodRefused(c: Context<Vars>): Response {
  c.header("cache-control", "private, no-store");
  c.header("allow", "GET, HEAD");
  return c.json({ error: "method_not_allowed" }, 405);
}

export async function opsOverridesHandler(c: Context<Vars>): Promise<Response> {
  c.header("cache-control", "private, no-store");
  c.header("referrer-policy", "no-referrer");
  const configured = c.env.OPS_CONTROL_TOKEN;
  if (
    !configured ||
    configured.length < 32 ||
    configured.length > 512 ||
    configured.trim() !== configured
  ) {
    return c.text("Not found", 404);
  }
  const url = new URL(c.req.url);
  if (url.search || c.req.url.includes("?")) return c.text("Query not allowed", 400);
  const authorization = c.req.header("authorization") ?? "";
  const presented = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  let admitted = false;
  if (presented) {
    const client = clientKey(c);
    const wait = takeAttempt(client);
    if (wait) {
      c.header("retry-after", String(wait));
      return c.text("Too many attempts", 429);
    }
    admitted = await qaTokenMatches(configured, presented);
    if (admitted) refundAttempt(client);
  }
  if (!admitted) {
    c.header("www-authenticate", "Bearer");
    return c.html(await renderSitePage({ kind: "ops-overrides" }), 401);
  }
  const record = await readRecord(c.env);
  const page = await renderSitePage({ kind: "ops-overrides", panel: panelFor(record) });
  return c.html(page, record ? 200 : 503);
}
