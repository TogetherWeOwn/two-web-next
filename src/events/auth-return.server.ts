import { fitsUtf8ByteLimit } from "../http/length-limit";
import { type ArchiveContext, archiveEventHref, attendeePageHref } from "./attendee-paths";

export function authReturnHref(
  eventKey: string,
  archive: ArchiveContext | null | undefined,
  attendeePage: number,
  maxBytes: number,
): string {
  const withArchive = archiveEventHref(eventKey, archive, attendeePage);
  if (fitsUtf8ByteLimit(withArchive, maxBytes)) return withArchive;
  const pageOnly = archiveEventHref(eventKey, null, attendeePage);
  return fitsUtf8ByteLimit(pageOnly, maxBytes) ? pageOnly : attendeePageHref(eventKey, 1);
}
