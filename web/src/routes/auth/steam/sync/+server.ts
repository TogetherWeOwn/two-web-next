import { env } from "cloudflare:workers";
import { respondToSteamSync } from "../../../../../../src/steam/sync";

export const POST = ({ request }: { request: Request }) => respondToSteamSync(request, env);
