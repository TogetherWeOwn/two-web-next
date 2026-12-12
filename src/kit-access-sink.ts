import type { AccessSink } from "./access-log";
import { dbFor } from "./admin/db";
import { recordAccess } from "./admin/store-access";
import type { Env } from "./env";

export function kitAccessSink(env: Env): () => Promise<AccessSink | null> {
  return async () => {
    const db = await dbFor({ env });
    return db ? (entry) => recordAccess(db, entry) : null;
  };
}
