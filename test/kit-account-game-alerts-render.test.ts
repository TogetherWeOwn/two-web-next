import { afterAll, beforeAll, expect, it } from "vitest";
import { createKitSsrRenderer } from "./helpers/kit-ssr-render";

let renderer: Awaited<ReturnType<typeof createKitSsrRenderer>>;
beforeAll(async () => {
  renderer = await createKitSsrRenderer("web/src/lib/AccountGameLists.svelte");
});
afterAll(() => renderer.cleanup());

const game = (slug: string) => ({ igdbId: slug.length, slug, name: slug.toUpperCase() });
type Alert = { belowCents: number; email: boolean; discord: boolean };
const render = (alertsEnabled: boolean, alerts: Record<string, Alert> = {}) =>
  renderer.renderPage(
    {},
    {
      lists: {
        wishlist: [game("a"), game("bb")],
        ignored: [game("ccc")],
        owned: [],
        hidden: [],
        alerts,
      },
      notSaved: false,
      alertsEnabled,
    },
  );
const forms = (html: string) => html.match(/<form[\s\S]*?<\/form>/g) ?? [];

it("shows no alert control while the alert flag is off", () => {
  const html = render(false, { a: { belowCents: 999, email: false, discord: true } });
  expect(html).not.toContain('name="alert"');
  expect(html).not.toContain("Discord DM");
});

it("offers a Discord-only alert on each wishlist game, never on ignored games", () => {
  const html = render(true);
  const alertForms = forms(html).filter((f) => f.includes('name="alert"'));
  expect(alertForms).toHaveLength(2);
  for (const form of alertForms) {
    expect(form).toContain('name="channel" value="discord"');
    expect(form).not.toContain('value="email"');
  }
  expect(html).not.toContain("Save Discord price alert for CCC");
  expect(html).toContain("Price alerts go by Discord DM only.");
  expect(html).toContain("Email alerts are not sent yet.");
  expect(html).not.toContain("Turn off alert");
});

it("shows a saved Discord alert and labels a stored email channel as not sent", () => {
  const html = render(true, {
    a: { belowCents: 1999, email: false, discord: true },
    bb: { belowCents: 500, email: true, discord: false },
  });
  expect(html).toContain("Discord DM when the US Steam price is $19.99 or less.");
  expect(html).toMatch(/name="alert"[^>]*value="19\.99"/);
  expect(html).toContain("No Discord price alert.");
  expect(html).toContain("Your saved email alert is not sent yet.");
  const off = forms(html).filter((f) => f.includes('name="alert" value="off"'));
  expect(off).toHaveLength(2);
});
