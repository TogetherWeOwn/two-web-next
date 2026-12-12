import type { Db } from "../db/index";
import { isDatabaseUnavailable } from "../db/errors";
import { alertRequestError } from "../alerts";
import { getJoinAttempt, type JoinAttemptRow } from "./reads";

export type KitJoinAttemptDetailView = {
  id: number;
  outcome: string;
  source: string | null;
  requestId: string | null;
  discordId: string | null;
  createdAt: string;
};

export type KitJoinAttemptDetailOutcome =
  | { kind: "notFound" }
  | { kind: "unavailable" }
  | { kind: "ok"; view: KitJoinAttemptDetailView };

export type KitJoinAttemptDetailDeps = {
  db: Db | null;
  get?: (db: Db, id: number) => Promise<{ attempt: JoinAttemptRow } | null>;
};

/**
 * Admit only the Hono handler's canonical positive-decimal ID spelling:
 * no leading zeros, no sign, no decimals, within safe-integer range.
 */
export function parseJoinAttemptId(raw: string): number | null {
  if (!/^[1-9]\d*$/.test(raw)) return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) ? id : null;
}

export async function resolveKitJoinAttemptDetail(
  rawId: string,
  deps: KitJoinAttemptDetailDeps,
): Promise<KitJoinAttemptDetailOutcome> {
  const id = parseJoinAttemptId(rawId);
  if (id === null) return { kind: "notFound" };
  if (!deps.db) return { kind: "unavailable" };
  const get = deps.get ?? getJoinAttempt;
  let found: { attempt: JoinAttemptRow } | null;
  try {
    found = await get(deps.db, id);
  } catch (err) {
    if (isDatabaseUnavailable(err)) return { kind: "unavailable" };
    alertRequestError(err, { method: "GET", route: "/admin/join-attempts/:id" });
    throw err;
  }
  if (!found) return { kind: "notFound" };
  const row = found.attempt;
  return {
    kind: "ok",
    view: {
      id: row.id,
      outcome: row.outcome,
      source: row.source,
      requestId: row.requestId,
      discordId: row.discordId,
      createdAt: row.createdAt.toISOString(),
    },
  };
}
