import { error } from "@sveltejs/kit";
import { alertRequestError } from "../../../../src/alerts";

/** Kit answers 500 when a load throws. A member page that cannot read its data answers 503. */
export async function memberPageLoad<T>(
  route: string,
  requestId: string | undefined,
  load: () => Promise<T>,
): Promise<T> {
  try {
    return await load();
  } catch (err) {
    if (typeof (err as { status?: unknown } | null)?.status === "number") throw err;
    alertRequestError(err, { method: "GET", route, requestId });
    error(503, "Member data is temporarily unavailable.");
  }
}
