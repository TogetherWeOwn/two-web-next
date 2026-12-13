import { CROSSPLAY_PATH, CROSSPLAY_TITLE } from "./crossplay";
import { PAGE_DESCRIPTIONS, SITE_DESCRIPTION, canonicalUrl, stripTrailingSlash } from "./seo";
import { PRODUCTION_APEX } from "./http/robots";
import { PLANNER_DESCRIPTION, PLANNER_PATH, PLANNER_TITLE } from "./timezone-planner";

export const ORGANIZATION_ID_SUFFIX = "/#organization";
export const WEBSITE_ID_SUFFIX = "/#website";
export const ONLINE_EVENT_ATTENDANCE_MODE = "https://schema.org/OnlineEventAttendanceMode";

const SITE_NAME = "Together We Own";

export interface JsonLdEventInput {
  eventKey: string;
  title: string;
  description: string | null;
  startsAt: Date;
  endsAt: Date;
  location: string | null;
  status: string;
}

const baseUrl = (appUrl: string): string => stripTrailingSlash(appUrl);

export function organizationId(appUrl: string): string {
  return `${baseUrl(appUrl)}${ORGANIZATION_ID_SUFFIX}`;
}

export function websiteId(appUrl: string): string {
  return `${baseUrl(appUrl)}${WEBSITE_ID_SUFFIX}`;
}

export function buildOrganization(appUrl: string): Record<string, unknown> {
  const base = baseUrl(appUrl);
  return {
    "@type": "Organization",
    "@id": organizationId(appUrl),
    name: SITE_NAME,
    url: base,
    logo: `${base}/logo.svg`,
    description: SITE_DESCRIPTION,
  };
}

export function buildWebSite(appUrl: string): Record<string, unknown> {
  const base = baseUrl(appUrl);
  return {
    "@type": "WebSite",
    "@id": websiteId(appUrl),
    url: base,
    name: SITE_NAME,
    publisher: { "@id": organizationId(appUrl) },
  };
}

export function buildSiteGraph(appUrl: string): {
  "@context": string;
  "@graph": Record<string, unknown>[];
} {
  return {
    "@context": "https://schema.org",
    "@graph": [buildOrganization(appUrl), buildWebSite(appUrl)],
  };
}

export function crossplayJsonLd(appUrl: string): string {
  const url = canonicalUrl(appUrl, CROSSPLAY_PATH);
  return safeJsonLd({
    "@context": "https://schema.org",
    "@type": "WebApplication",
    "@id": `${url}#application`,
    name: CROSSPLAY_TITLE,
    url,
    description: PAGE_DESCRIPTIONS.crossplay,
    applicationCategory: "UtilitiesApplication",
    operatingSystem: "Any",
    isAccessibleForFree: true,
    publisher: { "@id": organizationId(appUrl) },
  });
}

function eventLocation(location: string | null, base: string): Record<string, unknown> {
  if (location && /^https?:/.test(location)) {
    return { "@type": "VirtualLocation", url: location };
  }
  if (location) {
    return { "@type": "VirtualLocation", url: base, name: location };
  }
  return { "@type": "VirtualLocation", url: base };
}

export function buildEventNode(e: JsonLdEventInput, appUrl: string): Record<string, unknown> {
  const base = baseUrl(appUrl);
  const canonical = canonicalUrl(appUrl, `/e/${e.eventKey}`);
  return {
    "@context": "https://schema.org",
    "@type": "Event",
    "@id": canonical,
    name: e.title,
    ...(Number.isFinite(e.startsAt.getTime()) ? { startDate: e.startsAt.toISOString() } : {}),
    ...(Number.isFinite(e.endsAt.getTime()) ? { endDate: e.endsAt.toISOString() } : {}),
    eventStatus:
      e.status === "cancelled"
        ? "https://schema.org/EventCancelled"
        : "https://schema.org/EventScheduled",
    eventAttendanceMode: ONLINE_EVENT_ATTENDANCE_MODE,
    location: eventLocation(e.location, base),
    ...(e.description ? { description: e.description } : {}),
    url: canonical,
    organizer: { "@id": organizationId(appUrl) },
  };
}

export const PLANNER_CANONICAL = canonicalUrl(`https://${PRODUCTION_APEX}`, PLANNER_PATH);

export function plannerJsonLd(): string {
  return safeJsonLd({
    "@context": "https://schema.org",
    "@type": "WebApplication",
    "@id": PLANNER_CANONICAL,
    name: PLANNER_TITLE,
    description: PLANNER_DESCRIPTION,
    url: PLANNER_CANONICAL,
    applicationCategory: "UtilitiesApplication",
    operatingSystem: "Any",
    isAccessibleForFree: true,
    publisher: { "@id": organizationId(`https://${PRODUCTION_APEX}`) },
  });
}

export function escapeJsonLdText(serialized: string): string {
  return serialized
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export function safeJsonLd(value: unknown): string {
  return escapeJsonLdText(JSON.stringify(value));
}

export function siteJsonLd(appUrl: string): string {
  return safeJsonLd(buildSiteGraph(appUrl));
}

export function eventJsonLd(e: JsonLdEventInput, appUrl: string): string {
  return safeJsonLd(buildEventNode(e, appUrl));
}
