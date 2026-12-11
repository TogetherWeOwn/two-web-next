import type { APIRequestContext, Page, TestInfo } from "@playwright/test";

async function homeHeadlines(guest: Page): Promise<string[] | null> {
  try {
    const response = await guest.goto("/", { waitUntil: "domcontentloaded", timeout: 5_000 });
    if (response?.status() !== 200) return null;
    return await guest
      .getByTestId("featured-content")
      .getByTestId("featured-item")
      .getByRole("heading", { level: 3 })
      .allTextContents();
  } catch {
    return null;
  }
}

export async function homeHasHeadline(
  guest: Page,
  headline: string,
  present: boolean,
): Promise<boolean> {
  const headlines = await homeHeadlines(guest);
  return headlines !== null && headlines.includes(headline) === present;
}

export async function cleanupFeaturedFixture(
  request: APIRequestContext,
  id: string,
  origin: string,
  testInfo: Pick<TestInfo, "annotations">,
): Promise<void> {
  const status = await request
    .post(`/admin/featured/${id}/delete`, {
      headers: { Origin: origin },
      maxRedirects: 0,
      timeout: 5_000,
    })
    .then((response) => response.status())
    .catch(() => -1);
  if (status !== 303 && status !== 404) {
    testInfo.annotations.push({
      type: "featured-cleanup-failed",
      description: JSON.stringify({ id, status }),
    });
  }
}
