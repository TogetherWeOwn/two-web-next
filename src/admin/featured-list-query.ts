import { exceedsCodeUnitLimit } from "../http/length-limit";
import type { ListParams, SortOrder } from "./table-list";

export type FeaturedSort = "position" | "updated_at";
export type FeaturedListQuery = {
  published: "" | "1" | "0";
  q: string;
  sort: FeaturedSort;
  order: SortOrder;
  page: number;
};
export const FEATURED_PAGE_SIZE = 25;

const FEATURED_FREE_TEXT_MAX_LENGTH = 128;
const boundFeaturedFreeText = (value: string): string =>
  exceedsCodeUnitLimit(value, FEATURED_FREE_TEXT_MAX_LENGTH) ? "" : value;

export function parseFeaturedListQuery(params: ListParams): FeaturedListQuery {
  const page = Number(params.page);
  return {
    published: params.published === "1" || params.published === "0" ? params.published : "",
    q: boundFeaturedFreeText((params.q ?? "").replaceAll(String.fromCharCode(0), "").trim()),
    sort: params.sort === "updated_at" ? "updated_at" : "position",
    order: params.order === "desc" ? "desc" : "asc",
    page:
      /^\d+$/.test(params.page ?? "") &&
      Number.isSafeInteger(page) &&
      page > 0 &&
      Number.isSafeInteger(page * FEATURED_PAGE_SIZE)
        ? page
        : 1,
  };
}

export function featuredListUrl(
  query: FeaturedListQuery,
  patch: Partial<FeaturedListQuery> = {},
): string {
  const q = { ...query, ...patch };
  const params = new URLSearchParams({ sort: q.sort, order: q.order });
  if (q.published) params.set("published", q.published);
  if (q.q) params.set("q", q.q);
  if (q.page > 1) params.set("page", String(q.page));
  return `/admin/featured?${params}`;
}

export function featuredListHasFilters(query: FeaturedListQuery): boolean {
  return Boolean(query.q || query.published);
}

export function featuredListClearUrl(query: FeaturedListQuery): string {
  return featuredListUrl(query, { q: "", published: "", page: 1 });
}

export function featuredEmptyText(query: FeaturedListQuery): string {
  if (query.page > 1) return "No results on this page.";
  return featuredListHasFilters(query)
    ? "No featured content matches these filters."
    : "No featured content yet.";
}
