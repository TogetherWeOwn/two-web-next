import { hasUrlUserinfo, isFeaturedImageUrl } from "./image-policy";

export function featuredImageAllowed(raw: string, appUrl: string, imageHosts?: string): boolean {
  if (hasUrlUserinfo(raw)) return false;
  try {
    const image = new URL(raw, appUrl);
    const site = new URL(appUrl);
    return (
      !image.username &&
      !image.password &&
      (image.protocol === "http:" || image.protocol === "https:") &&
      (image.origin === site.origin || isFeaturedImageUrl(raw, imageHosts))
    );
  } catch {
    return false;
  }
}

export function featuredImageSrc(raw: string, appUrl: string, imageHosts?: string): string | null {
  if (!featuredImageAllowed(raw, appUrl, imageHosts)) return null;
  try {
    const image = new URL(raw, appUrl);
    const site = new URL(appUrl);
    if (image.origin === site.origin) {
      // A pathname starting with `//` is same-origin for CSP but renders as a
      // protocol-relative URL: suppress it like any other blocked image.
      if (image.pathname.startsWith("//")) return null;
      return `${image.pathname}${image.search}${image.hash}`;
    }
    return image.href;
  } catch {
    return null;
  }
}
