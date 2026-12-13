import { ACTIVITY_LOG_PAGE_SIZE, parseActivityLogQuery } from "./table-list";
import type { Db } from "../db/index";
import { isDatabaseUnavailable } from "../db/errors";
import type { Env } from "../env";
import { alertRequestError } from "../alerts";
import { listActivityLog, type ActivityLogViewerRow } from "./reads";
import { dbFor } from "./db";
import { formatAdminTime } from "./chronology";

export { formatActivityCauser } from "./table-list";

export type KitActivityLogRow = Omit<ActivityLogViewerRow, "createdAt"> & {
  createdAt: string | null;
};

export type ActivityLogListFn = (
  db: Db,
  opts: { subject?: string; causer?: string; page?: number },
) => Promise<ActivityLogViewerRow[]>;

export interface ActivityLogLoadArgs {
  env: Env;
  subjectParam: string | null;
  causerParam: string | null;
  pageParam: string | null;
  setHeaders: (headers: Record<string, string>) => void;
  dbForFn?: (c: { env: Env }) => Promise<Db | null>;
  listFn?: ActivityLogListFn;
  requestId?: string;
}

export function activityLogUnavailable(): Error & { status: number } {
  return Object.assign(new Error("Admin temporarily unavailable"), { status: 503 });
}

const PRIVATE_NO_STORE = { "cache-control": "private, no-store" };

function reportLoadFailure(
  err: unknown,
  setHeaders: (headers: Record<string, string>) => void,
  requestId?: string,
): never {
  if (!isDatabaseUnavailable(err)) {
    alertRequestError(err, { method: "GET", route: "/admin/activity-log", requestId });
  }
  setHeaders(PRIVATE_NO_STORE);
  throw activityLogUnavailable();
}

/**
 * Load the viewer page. Exactly one setHeaders call per path: SvelteKit
 * throws `header_already_set` on a double-set, so the caller must not set
 * headers again on a throw. Rows carry exact ISO instants, or null for
 * unusable timestamps; the shared adapter supplies the same UTC labels as
 * Hono.
 */
export async function loadActivityLogPage({
  env,
  subjectParam,
  causerParam,
  pageParam,
  setHeaders,
  dbForFn = dbFor,
  listFn = listActivityLog,
  requestId,
}: ActivityLogLoadArgs): Promise<{
  rows: KitActivityLogRow[];
  query: { subject: string; causer: string; page: number };
  hasNext: boolean;
}> {
  let db: Db | null;
  try {
    db = await dbForFn({ env });
  } catch (err) {
    reportLoadFailure(err, setHeaders, requestId);
  }
  if (!db) {
    setHeaders(PRIVATE_NO_STORE);
    throw activityLogUnavailable();
  }
  const query = parseActivityLogQuery({
    subject: subjectParam ?? undefined,
    causer: causerParam ?? undefined,
    page: pageParam ?? undefined,
  });
  try {
    const fetched = await listFn(db, query);
    const rows = fetched.slice(0, ACTIVITY_LOG_PAGE_SIZE).map((r) => ({
      ...r,
      createdAt: formatAdminTime(r.createdAt).iso,
    }));
    setHeaders(PRIVATE_NO_STORE);
    return { rows, query, hasNext: fetched.length > ACTIVITY_LOG_PAGE_SIZE };
  } catch (err) {
    reportLoadFailure(err, setHeaders, requestId);
  }
}
