import type { Context } from "./http/context";
import { jsonRefusal } from "./json-refusal";
import { forbidden, prefersHtmlError, varyAccept } from "./errors";

export { SAME_ORIGIN_EXEMPTIONS, UNSAFE_METHODS } from "./http/same-origin";

export function crossOriginRefusal(c: Context) {
  c.header("cache-control", "no-store, private");
  varyAccept(c);
  if (prefersHtmlError(c)) return forbidden(c);
  return jsonRefusal(c, "cross_origin", 403);
}
