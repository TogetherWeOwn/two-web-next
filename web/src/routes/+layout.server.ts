import { safeRequestId } from "../../../src/request-log";
import type { LayoutServerLoad } from "./$types";

export const trailingSlash = "ignore";

export const load: LayoutServerLoad = ({ locals }) => {
  const viewer = locals.status === "authenticated" ? locals.session : null;
  return {
    requestId: safeRequestId(locals.requestId),
    restoredWrite: locals.restoredWrite === true,
    ...(locals.dealsLinked === true && { dealsLinked: true }),
    ...(viewer && {
      viewer: {
        username: viewer.username,
        member: viewer.member,
        moderator: viewer.moderator,
      },
    }),
  };
};
