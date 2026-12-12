export function attendeePageHref(eventKey: string, page: number): string {
  return page <= 1 ? `/e/${eventKey}` : `/e/${eventKey}?attendees=${page}`;
}

export interface ArchiveContext {
  page: number;
  q: string;
}

export function archiveEventHref(
  eventKey: string,
  archive: ArchiveContext | null | undefined,
  attendeePage = 1,
  review = false,
): string {
  const path = attendeePageHref(encodeURIComponent(eventKey), attendeePage);
  if (!archive && !review) return path;
  const [base, search] = path.split("?");
  const params = new URLSearchParams(search);
  if (archive) {
    params.set("archivePage", String(archive.page));
    if (archive.q) params.set("archiveQuery", archive.q);
  }
  if (review) params.set("review", "1");
  return `${base}?${params}`;
}

export function rsvpPageReturnPath(eventKey: string, page: number): string {
  const base = `/e/${encodeURIComponent(eventKey)}`;
  return Number.isSafeInteger(page) && page > 1 ? `${base}?attendees=${page}` : base;
}

export function rsvpActionHref(eventKey: string, page: number): string {
  const base = `/e/${encodeURIComponent(eventKey)}/rsvp`;
  return Number.isSafeInteger(page) && page > 1 ? `${base}?attendees=${page}` : base;
}
