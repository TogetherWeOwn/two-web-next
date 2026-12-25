import { inject, vi } from "vitest";
import { worker } from "./helpers/cloudflare-workers";

vi.mock("../src/site-page", async (importOriginal) => {
  const sitePage = await importOriginal<typeof import("../src/site-page")>();
  return {
    ...sitePage,
    async renderSitePage(page: import("../src/site-page").SitePage) {
      if (worker.getStore()) return sitePage.renderSitePage(page);
      const pages = await import(/* @vite-ignore */ inject("sitePages"));
      return pages.renderSitePage(page);
    },
  };
});
