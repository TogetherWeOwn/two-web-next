import postgres from "postgres";
import { warnAdmissionStoreFailureFor } from "../admission-diagnostics";

import { isDatabaseUnavailable } from "../db/errors";
import type { Env } from "../env";
import { databaseOptions, databaseUrl } from "../db/connection";
import { requestClientKey } from "../throttle";
import { type Sql } from "../sessions";
import {
  type BotAdd,
  JOIN_THROTTLE_BUCKET,
  JOIN_THROTTLE_PER_MINUTE,
  checkJoinThrottle,
} from "./service";

export const JOIN_STATE_COOKIE = "__Host-two_join_state";
export const JOIN_SOURCE_COOKIE = "__Host-two_join_source";
export const JOIN_NEXT_COOKIE = "__Host-two_join_next";
export const STATE_TTL_SECONDS = 600;
export const JOURNEY_TTL_SECONDS = 600;

export const JOIN_START_FAILED_NOTICE = "start-failed";

export type JoinRouteDeps = {
  store?: () => Promise<Sql | null>;
  bot?: (botToken: string) => BotAdd;
};
export type EnvWithJoin = Env & { JOIN_DEPS?: JoinRouteDeps };

export async function joinStoreFor(env: Env): Promise<Sql | null> {
  const deps = (env as EnvWithJoin).JOIN_DEPS;
  if (deps?.store) return deps.store();
  const url = databaseUrl(env);
  if (!url) return null;
  return postgres(url, databaseOptions) as unknown as Sql;
}

export const joinRedirectUri = (env: Env) => `${env.APP_URL}/join/callback`;

export function joinThrottleVerdict(request: Request, env: Env, requestId: unknown) {
  const bucket = `${JOIN_THROTTLE_BUCKET}:${requestClientKey(request.headers)}`;
  return joinStoreFor(env)
    .then((sql) => checkJoinThrottle(sql, bucket, JOIN_THROTTLE_PER_MINUTE))
    .catch((err: unknown) => {
      if (isDatabaseUnavailable(err)) throw err;
      warnAdmissionStoreFailureFor(requestId, "join", err);
      return { limited: false } as const;
    });
}
