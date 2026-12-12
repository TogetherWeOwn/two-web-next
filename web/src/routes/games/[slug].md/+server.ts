import { env } from "cloudflare:workers";
import { mdText } from "../../../../../src/ai-friendly/md";
import { markdownOk } from "../../../../../src/ai-friendly/response";
import { catalogDb, readCatalogGameFacts } from "../../../../../src/games/catalog";
import {
  catalogBuildEnabled,
  catalogNotFound,
  gameMarkdownSlugFromPath,
} from "../../../../../src/games/routes";
import { canonicalUrl } from "../../../../../src/seo";
import type { RequestHandler } from "./$types";

export const trailingSlash = "ignore";

const inline = (text: string) => mdText(text.replace(/\s+/g, " ").trim());

export const GET: RequestHandler = async ({ request, params }) => {
  const slug = gameMarkdownSlugFromPath(new URL(request.url).pathname);
  if (!slug || params.slug !== slug || !catalogBuildEnabled() || env.IGDB_GAMES_ENABLED !== "true")
    return catalogNotFound(request);

  const game = await readCatalogGameFacts(await catalogDb(env), slug);
  if (!game) return catalogNotFound(request);

  const canonical = canonicalUrl(env.APP_URL, `/games/${slug}`);
  const facts = [
    ["Platforms", game.platforms],
    ["Genres", game.genres],
    ["Developer", game.developers],
    ["Publisher", game.publishers],
    ["First release", game.releaseDate ? [game.releaseDate] : []],
  ] as const;
  const body = [
    `# ${inline(game.name)}`,
    `Canonical: <${canonical}>`,
    game.summary && inline(game.summary),
    facts
      .filter(([, values]) => values.length)
      .map(([label, values]) => `- ${label}: ${values.map(inline).join(", ")}`)
      .join("\n"),
    `[View on IGDB.com](${game.igdbUrl ?? "https://www.igdb.com"})`,
  ]
    .filter(Boolean)
    .join("\n\n");
  const response = await markdownOk(request, env.APP_URL, `${body}\n`, "no-store");
  response.headers.set("link", `<${canonical}>; rel="canonical"`);
  return request.method === "HEAD" ? new Response(null, response) : response;
};

export const HEAD = GET;
