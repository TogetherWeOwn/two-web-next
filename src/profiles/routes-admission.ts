import postgres from "postgres";

import { databaseOptions, databaseUrl } from "../db/connection";
import type { Env } from "../env";

import { checkJoinThrottle } from "../join/service";
import type { Sql } from "../sessions";
import { type Verdict } from "./routes-shared";

export const PROFILE_WRITE_THROTTLE_PER_MINUTE = 30;

export async function profileWriteThrottleFor(env: Env, bucket: string): Promise<Verdict> {
  const url = databaseUrl(env);
  if (!url) return { limited: false };
  const sql = postgres(url, databaseOptions) as unknown as Sql;
  return checkJoinThrottle(sql, bucket, PROFILE_WRITE_THROTTLE_PER_MINUTE);
}
