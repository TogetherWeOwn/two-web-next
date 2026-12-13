import { currentlyVisible, type FeaturedWindow } from "./featured-status";

export type FeaturedPolicyActor = { moderator: boolean } | null | undefined;

export function canManageFeaturedContent(actor: FeaturedPolicyActor): boolean {
  return actor?.moderator === true;
}

export const canCreateFeaturedContent = canManageFeaturedContent;
export const canUpdateFeaturedContent = canManageFeaturedContent;
export const canDeleteFeaturedContent = canManageFeaturedContent;
export const canPublishFeaturedContent = canManageFeaturedContent;

export function isFeaturedPubliclyVisible(row: FeaturedWindow, now: Date = new Date()): boolean {
  return currentlyVisible(row, now);
}

export const FEATURED_WRITE_ROUTES = [
  "POST /admin/featured",
  "POST /admin/featured/:id",
  "POST /admin/featured/:id/unpublish",
  "POST /admin/featured/:id/delete",
] as const;
