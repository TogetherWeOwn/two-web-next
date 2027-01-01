import type { Reroute } from "@sveltejs/kit/hooks";
import { decodeSinglePath } from "../../src/http/path";

// The adapter has already served the build's files. Route any remaining
// asset miss through the site's 404 hook before Kit returns a plain-text
// error. Keep Kit's dynamic env endpoint and the original request intact.
export const reroute: Reroute = ({ url }) => {
  const path = decodeSinglePath(url.pathname);
  if (path?.startsWith("/_app") && path !== "/_app/env.js") return "/404";
};
