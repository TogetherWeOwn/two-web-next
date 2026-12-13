import { safeRequestId } from "../../../src/request-log";
import type { LayoutServerLoad } from "./$types";

export const trailingSlash = "ignore";

export const load: LayoutServerLoad = ({ locals }) => {
  return {
    requestId: safeRequestId(locals.requestId),
    restoredWrite: locals.restoredWrite === true,
    ...(locals.dealsLinked === true && { dealsLinked: true }),
  };
};
