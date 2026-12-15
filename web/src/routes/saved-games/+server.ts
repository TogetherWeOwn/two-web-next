import { env } from "cloudflare:workers";
import { Context } from "hono";
import { handleGuestGames } from "../../../../src/games/guest-games-route";
import { throttleGuard, WRITE_THROTTLE_PER_MINUTE } from "../../../../src/throttle";
import { accountGameStore, accountMember } from "#lib/server/account-member.ts";
import type { RequestHandler } from "./$types";

export const POST: RequestHandler = ({ request }) =>
  handleGuestGames(request, env, {
    principal: () => accountMember(request),
    account: accountGameStore,
    limit: () =>
      throttleGuard(new Context(request, { env }), "saved-games", WRITE_THROTTLE_PER_MINUTE),
  });
