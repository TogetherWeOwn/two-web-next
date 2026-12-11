import { fetchTokenRequest } from "../qa-request.mjs";
import {
  parseRetryAfterSeconds,
  qaLoginRetryBudgetMs,
  QA_LOGIN_MAX_ATTEMPTS,
  sleep,
} from "../qa-login-retry.mjs";
import { test, expect, stagingOrigin, moderatorStorageState } from "./fixtures";
import { loginQaIdentities } from "./qa-login";

// The real token travels in a request header here, but only over Node fetch
// (qa-request.mjs): Playwright records request headers into retained traces,
// and the failure artifacts are public. This spec still records no
// trace/video/screenshot artifacts as defense in depth, and the sweep in
// ci/scrub-qa-token.py remains the backstop.
test.use({ trace: "off", screenshot: "off", video: "off" });

test.beforeAll(async () => {
  test.setTimeout(30_000 + qaLoginRetryBudgetMs(2));
  await loginQaIdentities();
});

test("staging QA member session opens the member profile", async ({ page }) => {
  await page.goto("/profile");
  await expect(page.getByRole("heading", { name: "QA Member", exact: true })).toBeVisible();
});

test("staging QA moderator session opens the admin event list", async ({ browser }) => {
  const context = await browser.newContext({ storageState: moderatorStorageState });
  try {
    const page = await context.newPage();
    await page.goto("/admin/events");
    await expect(page.getByRole("heading", { name: "Events", exact: true })).toBeVisible();
  } finally {
    await context.close();
  }
});

async function probeQaStatus(
  label: string,
  token: string,
  identity: string,
  headers: Record<string, string>,
): Promise<number> {
  let response = await fetchTokenRequest(label, token, `${stagingOrigin}/auth/qa/${identity}`, {
    method: "POST",
    headers,
  });
  for (let attempt = 1; attempt < QA_LOGIN_MAX_ATTEMPTS && response.status === 429; attempt++) {
    const retryAfter = response.headers.get("retry-after");
    const retryAfterSeconds = parseRetryAfterSeconds(
      retryAfter === null ? undefined : { "retry-after": retryAfter },
    );
    await response.body?.cancel().catch(() => {});
    await sleep(retryAfterSeconds * 1000);
    response = await fetchTokenRequest(label, token, `${stagingOrigin}/auth/qa/${identity}`, {
      method: "POST",
      headers,
    });
  }
  const { status } = response;
  await response.body?.cancel().catch(() => {});
  return status;
}

test.describe("negative QA cases", () => {
  test("staging QA rejects a bad token and an unknown identity with 404", async () => {
    test.setTimeout(30_000 + qaLoginRetryBudgetMs(2));
    const origin = stagingOrigin;
    const bad = await probeQaStatus(
      "staging QA bad-token probe",
      "staging-e2e-wrong-token",
      "qa-member",
      {
        "X-TWO-QA-Auth": "staging-e2e-wrong-token",
        Origin: origin,
      },
    );
    expect(bad).toBe(404);
    const token = process.env.QA_AUTH_TOKEN ?? "";
    const unknown = await probeQaStatus(
      "staging QA unknown-identity probe",
      token,
      "no-such-identity",
      {
        "X-TWO-QA-Auth": token,
        Origin: origin,
      },
    );
    expect(unknown).toBe(404);
  });
});
