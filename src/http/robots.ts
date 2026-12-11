export const PRODUCTION_APEX = "togetherweown.com";

const hostOf = (value: string): string | null => {
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return null;
  }
};

export function robotsTagFor(appUrl: string, servingHost?: string): string | null {
  const configHost = hostOf(appUrl);
  if (configHost === null) return "noindex, nofollow";
  if (configHost !== PRODUCTION_APEX) return "noindex, nofollow";
  if (servingHost !== undefined && servingHost.toLowerCase() !== PRODUCTION_APEX) {
    return "noindex, nofollow";
  }
  return null;
}
