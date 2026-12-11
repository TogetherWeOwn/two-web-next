export const ONGOING_COPY = "Happening now";

export function isOngoing(e: { status: string; startsAt: Date; endsAt: Date }, now: Date): boolean {
  return (
    e.status === "published" &&
    e.startsAt.getTime() <= now.getTime() &&
    now.getTime() < e.endsAt.getTime()
  );
}
