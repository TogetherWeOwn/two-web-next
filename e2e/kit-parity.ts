import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { normalizeParityOrigins } from "../ci/kit-parity-origin.mjs";
import { normalizeSection } from "../ci/kit-section-contract.mjs";
import { STAGING_APP_URL } from "../src/qa";

export interface ParityTarget {
  name: "hono" | "kit";
  origin: string;
  ignoreHTTPSErrors: boolean;
}

export const HONO_ORIGIN = "https://localhost:8787";
export const KIT_ORIGIN =
  process.env.KIT_WORKER_ORIGIN ?? `http://127.0.0.1:${process.env.KIT_WORKER_PORT ?? "8788"}`;

export function parityTargets(): ParityTarget[] {
  return [
    { name: "hono", origin: HONO_ORIGIN, ignoreHTTPSErrors: true },
    { name: "kit", origin: KIT_ORIGIN, ignoreHTTPSErrors: false },
  ];
}

export function expectedKitMarker(path: string): string | null {
  const source = readFileSync(
    fileURLToPath(new URL("../src/route-ownership.ts", import.meta.url).href),
    "utf8",
  );
  const base = path.split(/[?#]/)[0] ?? path;
  const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match =
    source.match(new RegExp(`path:\\s*"${escaped}"[^}]*enabled:\\s*(true|false)`)) ??
    source.match(new RegExp(`enabled:\\s*(true|false)[^}]*path:\\s*"${escaped}"`));
  if (!match) return null;
  return match[1] === "true" ? "kit" : null;
}

export function kitFixtureSessionSecret(): string {
  const source = readFileSync(
    fileURLToPath(new URL("../ci/kit-worker-dev.mjs", import.meta.url).href),
    "utf8",
  );
  const secret = source.match(/SESSION_SECRET: "([^"]+)"/)?.[1];
  if (!secret) throw new Error("kit-parity: ci/kit-worker-dev.mjs supplies no SESSION_SECRET");
  return secret;
}

export function kitFixtureOwnsMemberBoard(): boolean {
  const source = readFileSync(
    fileURLToPath(new URL("../ci/kit-worker-dev.mjs", import.meta.url).href),
    "utf8",
  );
  return /KIT_PARITY_FIXTURE_MEMBER_BOARD: "true"/.test(source);
}

export function kitFixtureOwnsEventDetail(): boolean {
  const source = readFileSync(
    fileURLToPath(new URL("../ci/kit-worker-dev.mjs", import.meta.url).href),
    "utf8",
  );
  return /KIT_PARITY_FIXTURE_EVENT_DETAIL: "true"/.test(source);
}

export function normalizeOrigin(body: string, origin: string): string {
  return normalizeParityOrigins(body, origin, STAGING_APP_URL);
}

const SECRET_PATTERNS = [/X-TWO-QA-Auth/i, /__Host-two_session\s*=/, /DISCORD_BOT_TOKEN/i];

export function scrubSecrets(...bodies: string[]): string[] {
  const hits: string[] = [];
  for (const body of bodies) {
    for (const pattern of SECRET_PATTERNS) {
      if (pattern.test(body)) hits.push(String(pattern));
    }
  }
  return hits;
}

export function memberBoardTable(html: string): string {
  const match = html.match(/<table(?:\s[^>]*)?>[\s\S]*?<\/table>/);
  if (!match) throw new Error("member board table is missing");
  return normalizeSection(match[0]);
}

export interface MemberBoardDataRow {
  rank: unknown;
  username: unknown;
  count: unknown;
  isViewer: unknown;
}

// Rows from a SvelteKit `__data.json` body. Kit serves the load's return
// value devalue-flattened per node (`data: [{rows: 4, …}, …, [5], {rank:
// 7, …}, …]`): object values are indices into the same flattened array.
// Resolve exactly one level — the node carrying `rows`, then each row's
// rank/username/count/isViewer — so a `200 {}` or `rows: []` payload fails
// the shape assertion instead of passing on status alone.
export function memberBoardDataRows(text: string): MemberBoardDataRow[] {
  const payload: unknown = JSON.parse(text);
  const nodes =
    payload !== null && typeof payload === "object"
      ? (payload as { nodes?: unknown }).nodes
      : undefined;
  if (!Array.isArray(nodes)) throw new Error("member board __data.json carries no data nodes");
  for (const node of nodes) {
    if (node === null || typeof node !== "object") continue;
    const data = (node as { data?: unknown }).data;
    if (!Array.isArray(data)) continue;
    for (const entry of data) {
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
      const rowsRef = (entry as Record<string, unknown>).rows;
      if (typeof rowsRef !== "number") continue;
      const rowRefs: unknown = data[rowsRef];
      if (!Array.isArray(rowRefs))
        throw new Error("member board __data.json rows is not a flattened array");
      return rowRefs.map((ref) => {
        const row: unknown = typeof ref === "number" ? data[ref] : undefined;
        if (row === null || typeof row !== "object" || Array.isArray(row))
          throw new Error("member board __data.json row is not a flattened object");
        const fields = row as Record<string, unknown>;
        const resolved: MemberBoardDataRow = {
          rank: undefined,
          username: undefined,
          count: undefined,
          isViewer: undefined,
        };
        for (const key of ["rank", "username", "count", "isViewer"] as const) {
          const valueRef = fields[key];
          if (typeof valueRef !== "number")
            throw new Error(`member board __data.json row carries no ${key}`);
          resolved[key] = data[valueRef];
        }
        return resolved;
      });
    }
  }
  throw new Error("member board __data.json carries no rows");
}

export const PARITY_VIEWPORTS = [
  { name: "desktop", size: { width: 1280, height: 800 } },
  { name: "mobile", size: { width: 390, height: 844 } },
] as const;
