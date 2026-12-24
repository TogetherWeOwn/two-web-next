import { inject, vi } from "vitest";

vi.mock("../src/site-page", async (importOriginal) => {
  const sitePage = await importOriginal<typeof import("../src/site-page")>();
  sitePage.installSitePageRenderer(async (page) => {
    const { renderSitePage } = await import(/* @vite-ignore */ inject("sitePages"));
    return renderSitePage(page);
  });
  return sitePage;
});
