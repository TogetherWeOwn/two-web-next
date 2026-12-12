import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as adminSchema from "./admin-schema";
import * as schema from "./schema";

export function createDb(url: string) {
  const client = postgres(url, { max: 1 });
  return drizzle(client, { schema: { ...schema, ...adminSchema } });
}

export type Db = ReturnType<typeof createDb>;
export { adminSchema, schema };
