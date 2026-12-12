import type { Db } from "../db/index";
import { isDatabaseUnavailable } from "../db/errors";
import { alertRequestError } from "../alerts";
import { featuredStatus, type FeaturedStatus } from "../featured-status";
import {
  FEATURED_PAGE_SIZE,
  featuredEmptyText,
  parseFeaturedListQuery,
  type FeaturedListQuery,
} from "./featured-list-query";
import type { ListParams } from "./table-list";

export type KitFeaturedSourceRow = {
  id: number;
  title: string;
  isPublished: boolean;
  position: number;
  startsAt: Date | null;
  endsAt: Date | null;
  updatedAt: Date;
};

export type KitFeaturedRow = {
  id: number;
  title: string;
  status: FeaturedStatus;
  position: number;
  startsAt: string | null;
  endsAt: string | null;
  updatedAt: string;
};

export type KitFeaturedOutcome =
  | { kind: "unavailable" }
  | {
      kind: "ok";
      rows: KitFeaturedRow[];
      query: FeaturedListQuery;
      hasNext: boolean;
      emptyText: string;
    };

export type KitFeaturedDeps = {
  db: Db | null;
  list: (
    db: Db,
    opts: {
      published?: boolean;
      q?: string;
      sort?: string;
      order?: string;
      page?: string | number;
    },
  ) => Promise<KitFeaturedSourceRow[]>;
  now?: Date;
};

export async function resolveKitFeaturedList(
  params: ListParams,
  deps: KitFeaturedDeps,
): Promise<KitFeaturedOutcome> {
  if (!deps.db) return { kind: "unavailable" };
  const query = parseFeaturedListQuery(params);
  const now = deps.now ?? new Date();
  let fetched: KitFeaturedSourceRow[];
  try {
    fetched = await deps.list(deps.db, {
      ...query,
      published: query.published ? query.published === "1" : undefined,
    });
  } catch (err) {
    if (isDatabaseUnavailable(err)) return { kind: "unavailable" };
    alertRequestError(err, { method: "GET", route: "/admin/featured" });
    throw err;
  }
  const rows = fetched.slice(0, FEATURED_PAGE_SIZE).map((r) => ({
    id: r.id,
    title: r.title,
    status: featuredStatus(r, now),
    position: r.position,
    startsAt: r.startsAt ? r.startsAt.toISOString() : null,
    endsAt: r.endsAt ? r.endsAt.toISOString() : null,
    updatedAt: r.updatedAt.toISOString(),
  }));
  return {
    kind: "ok",
    rows,
    query,
    hasNext: fetched.length > FEATURED_PAGE_SIZE,
    emptyText: featuredEmptyText(query),
  };
}
