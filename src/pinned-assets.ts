export const PINNED_ASSET_CACHE_CONTROL = "public, max-age=31536000, immutable";

export function isPinnedAssetPath(pathname: string): boolean {
  return /^\/fonts\/[^/]+\.woff2$/.test(pathname);
}

export function withPinnedAssetCache(requestUrl: string, asset: Response): Response {
  let pathname: string;
  try {
    pathname = new URL(requestUrl).pathname;
  } catch {
    return asset;
  }
  if (!isPinnedAssetPath(pathname)) return asset;
  const headers = new Headers(asset.headers);
  headers.set("cache-control", PINNED_ASSET_CACHE_CONTROL);
  return new Response(asset.body, {
    status: asset.status,
    statusText: asset.statusText,
    headers,
  });
}
