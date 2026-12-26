export const IGDB_IMAGE_PATH = "/igdb-images";
export const IGDB_IMAGE_UPSTREAM = "https://images.igdb.com/igdb/image/upload";
const filename =
  /^\/(t_cover_(?:big|small(?:_2x)?)|t_logo_med|t_screenshot_med|t_1080p)\/[a-z0-9]{1,32}\.(jpg|webp|png|avif)$/;
const types = {
  jpg: "image/jpeg",
  webp: "image/webp",
  png: "image/png",
  avif: "image/avif",
} as const;

export function parseIgdbImagePath(path: string) {
  if (!path.startsWith(`${IGDB_IMAGE_PATH}/`)) return;
  const suffix = path.slice(IGDB_IMAGE_PATH.length);
  const match = filename.exec(suffix);
  if (match?.[0] !== suffix) return;
  const [, size, extension] = match;
  if (extension === "avif" && size !== "t_logo_med" && size !== "t_screenshot_med") return;
  return { suffix, type: types[extension as keyof typeof types] };
}

export const KIT_IGDB_IMAGE_ROUTE = {
  method: "GET",
  path: `${IGDB_IMAGE_PATH}/:size/:filename`,
  enabled: true,
  reads: "public",
  dynamic: {
    id: `${IGDB_IMAGE_PATH}/[size]/[filename]`,
    encoding: "literal",
    literalReason: "Immutable IGDB image proxy paths reject percent-encoded spellings.",
    matches: (raw: string) => Boolean(parseIgdbImagePath(raw)),
  },
} as const;

export function cachedIgdbCover(value: string | null): string | null {
  if (!value?.startsWith(`${IGDB_IMAGE_UPSTREAM}/t_cover_big/`)) return null;
  const path = IGDB_IMAGE_PATH + value.slice(IGDB_IMAGE_UPSTREAM.length);
  return parseIgdbImagePath(path) ? path : null;
}
