import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { TextDecoder } from "node:util";
import { z } from "zod";
import type { SubscriptionService } from "../src/games/subscription-services";

const root = join(import.meta.dirname, "..");
const output = join(root, "src/games/subscription-catalog.json");
const title = z.string().trim().min(1).max(250);
const xboxId = z.string().regex(/^[A-Z0-9]{12}$/);
const xboxPasses = new Set([
  "CFQ7TTC0KHS0", // Ultimate
  "CFQ7TTC0P85B", // Premium
  "CFQ7TTC0K5DJ", // Essential
  "CFQ7TTC0K6L8", // Console
  "CFQ7TTC0KGQ8", // PC
  "CFQ7TTC0K5DH", // EA Play, included with Ultimate on Xbox
]);

async function read(url: string | URL, init?: RequestInit): Promise<string> {
  const response = await fetch(url, {
    ...init,
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok || !response.body) throw new Error(`Catalog HTTP ${response.status}`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  let bytes = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) return text + decoder.decode();
    bytes += chunk.value.byteLength;
    if (bytes > 4 * 1024 * 1024) {
      await reader.cancel();
      throw new Error("Catalog body exceeded 4 MiB");
    }
    text += decoder.decode(chunk.value, { stream: true });
  }
}

const xboxProduct = z.object({
  productId: xboxId,
  title,
  productKind: z.string(),
  releaseDate: z.string().nullish(),
  includedWithPassesProductIds: z.array(xboxId).nullish(),
});

const xboxPage = z.object({
  channels: z.object({
    BROWSE: z.object({
      totalItems: z.number().int().min(100).max(2000),
      encodedCT: z.string().max(8192).nullish(),
      products: z
        .array(z.object({ productId: xboxId }))
        .min(1)
        .max(25),
    }),
  }),
  productSummaries: z.union([z.record(xboxId, xboxProduct), z.array(xboxProduct).max(25)]),
});

async function gamePass(now: number): Promise<string[]> {
  const filters = Buffer.from(
    JSON.stringify({
      orderby: { id: "orderby", choices: [{ id: "Title Asc" }] },
      IncludedInSubscription: { id: "IncludedInSubscription", choices: [{ id: "CFQ7TTC0KHS0" }] },
    }),
  ).toString("base64");
  const seen = new Set<string>();
  const titles: string[] = [];
  let total: number | undefined;
  let continuation: string | undefined;
  do {
    const payload = xboxPage.parse(
      JSON.parse(
        await read("https://emerald.xboxservices.com/xboxcomfd/browse?locale=en-US", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-ms-api-version": "1.1",
            "ms-cv": "twocatalog.0",
          },
          body: JSON.stringify({
            Filters: filters,
            ReturnFilters: false,
            ChannelKeyToBeUsedInResponse: "BROWSE",
            ChannelId: "",
            EncodedCT: continuation,
          }),
        }),
      ),
    );
    const page = payload.channels.BROWSE;
    total ??= page.totalItems;
    if (page.totalItems !== total || seen.size + page.products.length > total) {
      throw new Error("Xbox catalog changed during pagination");
    }
    const products = new Map(
      Object.values(payload.productSummaries).map((item) => [item.productId, item]),
    );
    for (const { productId } of page.products) {
      const product = products.get(productId);
      if (!product || seen.has(productId))
        throw new Error("Xbox catalog repeated or omitted a product");
      seen.add(productId);
      if (
        product.productKind === "Game" &&
        (!product.releaseDate || Date.parse(product.releaseDate) <= now) &&
        product.includedWithPassesProductIds?.some((id) => xboxPasses.has(id))
      )
        titles.push(product.title.replace(/\s*\((?:Windows|PC)\)$/i, ""));
    }
    continuation = page.encodedCT || undefined;
    // Xbox can overcount the final page. Reject a missing full page or a
    // missing continuation on a full page rather than publishing a partial sweep.
    if (
      !continuation &&
      seen.size < total &&
      (page.products.length === 25 || total - seen.size >= 25)
    ) {
      throw new Error(`Xbox catalog ended after ${seen.size} of ${total} products`);
    }
  } while (continuation && seen.size < total);
  return titles;
}

const playstationPage = z
  .array(
    z.object({
      count: z.number().int().nonnegative(),
      games: z.array(z.object({ nameEn: title })).max(150),
    }),
  )
  .length(27);

async function playStationPlus(): Promise<string[]> {
  const catalogs = await Promise.all(
    [
      "plus-games-list",
      "plus-classics-list",
      "plus-monthly-games-list",
      "ubisoft-classics-list",
    ].map(async (category) => {
      const url = new URL("https://www.playstation.com/bin/imagic/gameslist");
      url.search = new URLSearchParams({ locale: "en-us", categoryList: category }).toString();
      const groups = playstationPage.parse(JSON.parse(await read(url)));
      if (groups.some((group) => group.count !== group.games.length)) {
        throw new Error(`PlayStation catalog ${category} is incomplete`);
      }
      return groups.flatMap(({ games }) =>
        games.map(({ nameEn }) =>
          nameEn.replace(/\s+(?:PS4\s*(?:&|and|™)\s*PS5™?|PS[345]™?)$/i, ""),
        ),
      );
    }),
  );
  return catalogs.flat();
}

const eaPage = z.object({
  totalItems: z.number().int().min(20).max(200),
  items: z.array(z.object({ slug: z.string().min(1), title, isFreeToPlay: z.boolean() })).max(20),
});

async function eaPlay(): Promise<string[]> {
  const seen = new Set<string>();
  const titles: string[] = [];
  let total: number | undefined;
  do {
    const url = new URL("https://drop-api.ea.com/game/list/subscription");
    url.search = new URLSearchParams({
      locale: "en",
      "override-country-code": "US",
      subscriptionLevel: "ea-play",
      offset: String(seen.size),
      limit: "20",
    }).toString();
    const page = eaPage.parse(JSON.parse(await read(url)));
    total ??= page.totalItems;
    if (page.totalItems !== total || page.items.length !== Math.min(20, total - seen.size)) {
      throw new Error("EA Play catalog is incomplete");
    }
    for (const item of page.items) {
      if (seen.has(item.slug)) throw new Error("EA Play catalog repeated a product");
      seen.add(item.slug);
      if (!item.isFreeToPlay) titles.push(item.title);
    }
  } while (seen.size < total);
  return titles;
}

const ubisoftPage = z.object({
  nbHits: z.number().int().min(50).max(1000),
  nbPages: z.literal(1),
  hits: z
    .array(
      z.object({
        name: title,
        Edition: z.string().nullish(),
        availability: z.number().optional(),
        preorder: z.string().optional(),
        comingSoon: z.string().optional(),
        partofSubscriptionOffer: z.array(z.string()).nullish(),
      }),
    )
    .max(1000),
});

async function ubisoftPlus(): Promise<string[]> {
  const store = await read("https://store.ubisoft.com/us/ubisoftplus/games?lang=en_US");
  // The storefront publishes a read-only Algolia search key. Read it on each refresh.
  const key = /algolia-api-key="([a-f0-9]{32})" algolia-app-id="XELY3U4LOD"/.exec(store)?.[1];
  if (!key) throw new Error("Ubisoft storefront search configuration missing");
  const url = new URL(
    "https://xely3u4lod-dsn.algolia.net/1/indexes/production__us_ubisoft__products__default__best_sellers",
  );
  url.search = new URLSearchParams({
    hitsPerPage: "1000",
    facetFilters: '["product_type:Games"]',
    attributesToRetrieve: "name,Edition,partofSubscriptionOffer,availability,comingSoon,preorder",
    attributesToHighlight: "[]",
  }).toString();
  const catalog = ubisoftPage.parse(
    JSON.parse(
      await read(url, {
        headers: { "X-Algolia-Application-Id": "XELY3U4LOD", "X-Algolia-API-Key": key },
      }),
    ),
  );
  if (catalog.hits.length !== catalog.nbHits) throw new Error("Ubisoft+ catalog is incomplete");
  return catalog.hits.flatMap((game) => {
    if (
      game.availability !== 1 ||
      game.preorder === "true" ||
      game.comingSoon === "Yes" ||
      !game.partofSubscriptionOffer?.some(
        (plan) => plan === "Ubisoft+ Premium" || plan === "Ubisoft+ Classics",
      )
    )
      return [];
    const suffix = ` - ${game.Edition}`;
    return [
      game.Edition && game.name.endsWith(suffix) ? game.name.slice(0, -suffix.length) : game.name,
    ];
  });
}

const titleKey = (value: string) =>
  value
    .replace(/[®™©]/g, "")
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");

// Store and IGDB names that differ beyond punctuation. Keep known same-name
// releases out of automatic matching unless the source distinguishes them.
const aliases: Partial<Record<string, string>> = {
  back4bloodstandardedition: "back-4-blood",
  citiesskylinesplaystation4edition: "cities-skylines",
  deadspace2008: "dead-space",
  doometernalstandardedition: "doom-eternal",
  hollowknightvoidheartedition: "hollow-knight",
  stellarisconsoleedition: "stellaris",
  terrariaplaystation4edition: "terraria",
  tomclancysrainbowsixsiege: "rainbow-six-siege",
  tomclancysrainbowsixsiegeeliteedition: "rainbow-six-siege",
  twopointhospitaljumboedition: "two-point-hospital",
};
const ambiguous = new Set([
  "aloneinthedark",
  "deadspace",
  "doom",
  "needforspeedmostwanted",
  "prey",
  "residentevil2",
  "residentevil3",
  "residentevil4",
  "starwarsbattlefront",
  "starwarsbattlefrontii",
  "thief",
  "tombraider",
]);

export function matchSubscriptionTitles(
  titles: readonly string[],
  slugs: readonly string[],
): string[] {
  const byTitle = new Map<string, string | null>();
  for (const slug of slugs) {
    const key = titleKey(slug);
    byTitle.set(key, byTitle.has(key) ? null : slug);
  }
  const matches = new Set<string>();
  const known = new Set(slugs);
  for (const title of titles) {
    const key = titleKey(title);
    const slug = aliases[key] ?? (ambiguous.has(key) ? null : byTitle.get(key));
    if (slug && known.has(slug)) matches.add(slug);
  }
  return [...matches].sort();
}

async function refresh() {
  const now = new Date();
  // Add new catalog seed migrations here when they introduce matchable slugs.
  const seed = await Promise.all(
    ["1045_launch-game-catalog", "1051_popular-game-catalog"].map((name) =>
      readFile(join(root, `drizzle/${name}.sql`), "utf8"),
    ),
  );
  const slugs = [
    ...new Set(
      seed.flatMap((text) =>
        [...text.matchAll(/\(\d+, '([a-z0-9-]+)'(?:, true)?\)/g)].map(
          (match) => match[1] as string,
        ),
      ),
    ),
  ];
  const fetchTitles = {
    "game-pass": () => gamePass(now.getTime()),
    "ps-plus": playStationPlus,
    "ea-play": eaPlay,
    "ubisoft-plus": ubisoftPlus,
  } satisfies Record<SubscriptionService, () => Promise<string[]>>;
  const catalogs = await Promise.all(
    Object.entries(fetchTitles).map(async ([service, fetchTitles]) => {
      try {
        const titles = await fetchTitles();
        const matches = matchSubscriptionTitles(titles, slugs);
        if (matches.length < 10) throw new Error(`Only ${matches.length} matched games`);
        console.info(`${service}: ${titles.length} products, ${matches.length} matched games`);
        return [service, matches] as const;
      } catch (error) {
        throw new Error(`Could not refresh ${service}`, { cause: error });
      }
    }),
  );
  const snapshot = { checked: now.toISOString().slice(0, 10), games: Object.fromEntries(catalogs) };
  const temporary = `${output}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(snapshot, null, 2)}\n`, { flag: "wx" });
    await rename(temporary, output);
  } finally {
    await rm(temporary, { force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await refresh();
}
