import { parseSigned } from "hono/utils/cookie";
import { isKitNoticeDocument } from "./http/kit-notice-document";
import { safeNext } from "./join/service";
import { EXPIRED_WRITE_COOKIE } from "./write-recovery";

export { isKitNoticeDocument };

// Separate from the session bridge: public documents need only a signature
// check, never a session-store read. Expose a boolean, not the signed destination,
// through root layout data. Pending/tampered/unsafe values remain invisible.
export async function readKitRestoredWrite(
  request: Request,
  sessionSecret: string | undefined,
  isDataRequest = false,
): Promise<boolean> {
  if (!sessionSecret || !isKitNoticeDocument(request, isDataRequest)) return false;
  try {
    const cookies = await parseSigned(request.headers.get("cookie") ?? "", sessionSecret);
    const raw = cookies[EXPIRED_WRITE_COOKIE];
    return (
      typeof raw === "string" && raw.startsWith("restored|") && safeNext(raw.slice(9)) !== null
    );
  } catch {
    return false;
  }
}
