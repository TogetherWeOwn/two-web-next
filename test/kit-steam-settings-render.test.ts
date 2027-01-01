import { afterAll, beforeAll, expect, it } from "vitest";
import { createKitSsrRenderer } from "./helpers/kit-ssr-render";

let renderer: Awaited<ReturnType<typeof createKitSsrRenderer>>;
beforeAll(async () => {
  renderer = await createKitSsrRenderer("web/src/lib/SteamSettings.svelte");
});
afterAll(() => renderer.cleanup());

const render = (link: { syncOptIn: boolean; lastSyncedAt: string | null } | null) =>
  renderer.renderPage(
    {},
    { memberId: "900000000000000001", link, communityOptOut: true, canSync: true, notice: null },
  );

it("offers the Community opt-out to members without a Steam link", () => {
  const html = render(null);
  expect(html).toContain("Link Steam account");
  expect(html).toContain('id="community-counts-heading"');
  expect(html).toMatch(/name="opt_out" value="1" checked/);
  expect(html).toContain('name="preference" value="community-snapshots"');
});

it("keeps one Community opt-out beside a linked Steam account", () => {
  const html = render({ syncOptIn: true, lastSyncedAt: null });
  expect(html).toContain("Unlink Steam");
  expect(html.match(/value="community-snapshots"/g)).toHaveLength(1);
});

it("names the shown member in every form, so an old tab cannot change another account", () => {
  const forms = render({ syncOptIn: true, lastSyncedAt: null }).match(/<form[\s\S]*?<\/form>/g);
  expect(forms).toHaveLength(4);
  for (const form of forms!)
    expect(form).toContain('type="hidden" name="member" value="900000000000000001"');
});
