export function eventLinkAvailability(
  link: { endsAt: Date; rsvpOpen: boolean },
  now: Date,
): "Ended" | "RSVPs paused" | null {
  if (Number.isFinite(link.endsAt.getTime()) && link.endsAt.getTime() <= now.getTime()) {
    return "Ended";
  }
  if (!link.rsvpOpen) return "RSVPs paused";
  return null;
}
