import { env } from "cloudflare:workers";
import { publicRateLimitResponse } from "../../../../src/error-responses";
import { handleGuestGames } from "../../../../src/games/guest-games-route";
import { checkRequestThrottle, WRITE_THROTTLE_PER_MINUTE } from "../../../../src/throttle";
import { accountGameStore, accountMember } from "#lib/server/account-member.ts";
import type { RequestHandler } from "./$types";

export const POST: RequestHandler = ({ request }) =>
  handleGuestGames(request, env, {
    principal: () => accountMember(request),
    account: accountGameStore,
    limit: async () => {
      const ip = await checkRequestThrottle(request, env, "saved-games", WRITE_THROTTLE_PER_MINUTE);
      return ip.limited ? publicRateLimitResponse(request, undefined, ip.retryAfter) : null;
    },
  });
