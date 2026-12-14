import { env } from "cloudflare:workers";
import { handleGuestGames } from "../../../../src/games/guest-games-route";
import { accountGameStore, accountMember } from "#lib/server/account-member.ts";
import type { RequestHandler } from "./$types";

export const POST: RequestHandler = ({ request }) =>
  handleGuestGames(request, env, {
    principal: () => accountMember(request),
    account: accountGameStore,
  });
