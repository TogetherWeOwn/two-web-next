import {
  CROSSPLAY_FILTERS,
  CROSSPLAY_PATH,
  crossplayCache,
  crossplayResults,
} from "../../../../../src/crossplay";
import { CROSSPLAY_ORIGIN, canonicalUrl } from "../../../../../src/seo";
import { crossplayJsonLd } from "../../../../../src/seo-json-ld";
import type { PageServerLoad } from "./$types";

export const csr = false;

export const load: PageServerLoad = ({ url, setHeaders }) => {
  setHeaders({ "cache-control": crossplayCache(url.searchParams) });
  return {
    ...crossplayResults(url.searchParams),
    filterOptions: CROSSPLAY_FILTERS,
    canonical: canonicalUrl(CROSSPLAY_ORIGIN, CROSSPLAY_PATH),
    jsonLd: crossplayJsonLd(CROSSPLAY_ORIGIN),
  };
};
