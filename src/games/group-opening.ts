import { z } from "zod";
import { platformName, type SelectedOffer } from "./offer-selection";

/**
 * One group post as the bot would publish it to the site. The game and platform come from the
 * host, never from the post's title, and only a public post the host approved can be offered.
 */
const listing = z.object({
  id: z.string(),
  gameId: z.string(),
  platform: z.string(),
  title: z.string(),
  startsAt: z.string(),
  visibility: z.enum(["public", "private"]),
  hostApproved: z.boolean(),
  status: z.enum(["open", "closed"]),
  places: z.number().int().min(1),
  taken: z.number().int().min(0),
  destination: z
    .string()
    .regex(/^https:\/\/discord\.com\/channels\/\d{17,20}\/\d{17,20}\/\d{17,20}$/),
  checkedAt: z.string(),
});
const groupFeed = z.object({ data: z.array(listing) });

type Listing = z.infer<typeof listing>;
type Shown = Pick<Listing, "id" | "title" | "startsAt" | "checkedAt"> & { platform: string };

/**
 * How long a listing's seat count stands after the feed last checked it. An older check, or a
 * group whose start has passed, promises nothing, so a saved link or a cached view cannot offer
 * a place in a group that has since filled, closed or already started. A check later than the
 * visit has no known age, so it also promises nothing: no clock skew is allowed.
 */
export const LISTING_FRESH_MS = 15 * 60 * 1000;

/** A private group and a game without a group look the same, so the page never discloses one. */
export type GroupOpening =
  | (Shown & { state: "open"; places: number; open: number; destination: string })
  | (Shown & { state: "full" })
  | { state: "none" };

/**
 * The group for the visitor's selected offer: the same game and the offer's platform.
 * Seats come only from the host's places and joins, never from online or member counts.
 * Only a listing that has not started and was checked within LISTING_FRESH_MS of `now` counts.
 */
export function groupOpening(
  feed: unknown,
  gameId: string,
  offer: SelectedOffer | null,
  now: Date,
): GroupOpening {
  const parsed = groupFeed.safeParse(feed);
  if (!parsed.success || !offer?.platform || offer.state === "not_listed") return { state: "none" };
  const offered = parsed.data.data
    .map((group) => ({
      group,
      starts: Date.parse(group.startsAt),
      age: now.getTime() - Date.parse(group.checkedAt),
    }))
    .filter(
      ({ group, starts, age }) =>
        group.gameId === gameId &&
        platformName(group.platform) === offer.platform &&
        group.visibility === "public" &&
        group.hostApproved &&
        group.status === "open" &&
        starts > now.getTime() &&
        age >= 0 &&
        age <= LISTING_FRESH_MS,
    )
    .sort((a, b) => a.starts - b.starts)
    .map(({ group }) => group);
  const group = offered.find((g) => g.taken < g.places) ?? offered[0];
  if (!group) return { state: "none" };
  const shown = {
    id: group.id,
    title: group.title,
    startsAt: group.startsAt,
    checkedAt: group.checkedAt,
    platform: offer.platform,
  };
  if (group.taken >= group.places) return { ...shown, state: "full" };
  return {
    ...shown,
    state: "open",
    places: group.places,
    open: group.places - group.taken,
    destination: group.destination,
  };
}
