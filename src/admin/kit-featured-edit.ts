import type { Db } from "../db/index";
import { isDatabaseUnavailable } from "../db/errors";
import { alertRequestError } from "../alerts";
import {
  FEATURED_OPEN_END_COPY,
  FEATURED_OPEN_START_COPY,
  FEATURED_WINDOW_RULES_COPY,
  featuredBoundDisplay,
  featuredEligibilityReasonFor,
  featuredEligibilityStatus,
  type FeaturedEligibilityStatus,
} from "../featured-eligibility";
import { safeStoredLink } from "../featured";
import { featuredImageSrc } from "../featured-image";
import { parseRecordId } from "./record-id";
import { featuredSaveBaseline, SAVE_BASELINE_FIELD } from "./save-baseline";
import type { FeaturedEditRow } from "./store-featured";

export type KitFeaturedEditValues = {
  [SAVE_BASELINE_FIELD]: string;
  title: string;
  body: string;
  url: string;
  image_url: string;
  image_alt: string;
  is_published: string;
  position: string;
  starts_at: string;
  ends_at: string;
};

export type KitFeaturedEditView = {
  id: number;
  title: string;
  values: KitFeaturedEditValues;
  status: FeaturedEligibilityStatus;
  eligibilityReason: string;
  startsAtLabel: string;
  endsAtLabel: string;
  windowRules: string;
  visible: boolean;
  startsAt: string | null;
  endsAt: string | null;
  startsAtText: string | null;
  endsAtText: string | null;
  updatedAt: string;
  checkedAt: string;
  imageSrc: string | null;
  imageAlt: string;
  previewUrl: string | null;
};

export type KitFeaturedEditOutcome =
  | { kind: "notFound" }
  | { kind: "unavailable" }
  | { kind: "ok"; view: KitFeaturedEditView };

export type KitFeaturedEditDeps = {
  db: Db | null;
  get: (db: Db, id: number) => Promise<FeaturedEditRow | null>;
  now?: Date;
  appUrl?: string;
  imageHosts?: string;
};

export async function resolveKitFeaturedEdit(
  rawId: string,
  deps: KitFeaturedEditDeps,
): Promise<KitFeaturedEditOutcome> {
  const id = parseRecordId(rawId);
  if (id === null) return { kind: "notFound" };
  if (!deps.db) return { kind: "unavailable" };
  let row: FeaturedEditRow | null;
  try {
    row = await deps.get(deps.db, id);
  } catch (err) {
    if (isDatabaseUnavailable(err)) return { kind: "unavailable" };
    alertRequestError(err, { method: "GET", route: "/admin/featured/:id" });
    throw err;
  }
  if (!row) return { kind: "notFound" };
  const now = deps.now ?? new Date();
  const imageSrc = row.imageUrl
    ? featuredImageSrc(row.imageUrl, deps.appUrl ?? "", deps.imageHosts)
    : null;
  const previewUrl = safeStoredLink({ url: row.url }).url;
  const startBound = featuredBoundDisplay(row.startsAt, row.startsAtText);
  const endBound = featuredBoundDisplay(row.endsAt, row.endsAtText);
  const status = featuredEligibilityStatus(row, now);
  return {
    kind: "ok",
    view: {
      id: row.id,
      title: row.title,
      values: {
        [SAVE_BASELINE_FIELD]: await featuredSaveBaseline(row),
        title: row.title,
        body: row.body ?? "",
        url: row.url ?? "",
        image_url: row.imageUrl ?? "",
        image_alt: row.imageAlt ?? "",
        is_published: row.isPublished ? "on" : "",
        position: String(row.position),
        starts_at: row.startsAtText ?? "",
        ends_at: row.endsAtText ?? "",
      },
      status,
      eligibilityReason: featuredEligibilityReasonFor(status),
      startsAtLabel:
        startBound.kind === "instant"
          ? startBound.iso
          : startBound.kind === "text"
            ? startBound.text
            : FEATURED_OPEN_START_COPY,
      endsAtLabel:
        endBound.kind === "instant"
          ? endBound.iso
          : endBound.kind === "text"
            ? endBound.text
            : FEATURED_OPEN_END_COPY,
      windowRules: FEATURED_WINDOW_RULES_COPY,
      visible: status === "live",
      startsAt: startBound.kind === "instant" ? startBound.iso : null,
      endsAt: endBound.kind === "instant" ? endBound.iso : null,
      startsAtText: row.startsAtText ?? null,
      endsAtText: row.endsAtText ?? null,
      updatedAt: Number.isFinite(row.updatedAt.getTime()) ? row.updatedAt.toISOString() : "",
      checkedAt: now.toISOString(),
      imageSrc,
      imageAlt: row.imageAlt?.trim() || row.title,
      previewUrl,
    },
  };
}
