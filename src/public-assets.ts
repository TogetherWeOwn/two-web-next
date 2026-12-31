import publicAssetPaths from "./public-asset-paths.json";

const PUBLIC_ASSETS = new Set(publicAssetPaths);

export function isPublicAssetPath(pathname: string): boolean {
  // ASSETS redirects escaped names and repeated slashes to the canonical
  // file. Match once, but pass the original request through for that redirect.
  try {
    return PUBLIC_ASSETS.has(decodeURIComponent(pathname).replace(/\/+/g, "/"));
  } catch {
    return false;
  }
}
