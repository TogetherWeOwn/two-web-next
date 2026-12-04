import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { beforeAll, expect, it } from "vitest";
import { compileKitFixture } from "../ci/kit-hydration-harness.mjs";

const origin = "https://togetherweown.com";
const path = "/tools/game-picker";
let load;
let renderFixture;

const dataFor = (href) => load({ url: new URL(href, origin), setHeaders: () => {} });

beforeAll(async () => {
  const route = new URL("../web/src/routes/tools/game-picker/", import.meta.url);
  const fixture = fileURLToPath(new URL("+page.svelte", route));
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL("+page.server.ts", route))],
    bundle: true,
    format: "esm",
    logLevel: "error",
    platform: "node",
    write: false,
  });
  const source = Buffer.from(outputFiles[0].text).toString("base64");
  ({ load } = await import(`data:text/javascript;base64,${source}`));
  ({ renderFixture } = await compileKitFixture({ fixture, ssrOnly: true }));
});

it("renders native platform choices and returns only games with a compatible party pool", () => {
  const pc = dataFor(path);
  expect(pc.games.map(({ slug }) => slug)).toContain("deep-rock-galactic");

  const data = dataFor(`${path}?platforms=all`);
  const slugs = data.games.map(({ slug }) => slug);
  expect(slugs).toContain("helldivers-2");
  expect(slugs).not.toContain("deep-rock-galactic");
  expect(slugs).not.toContain("it-takes-two");
  const { body, head } = renderFixture({ data });
  expect(head).toContain(`rel="canonical" href="${origin}${path}"`);
  expect(body).toContain(`<form method="get" action="${path}"`);
  expect(body).toContain('type="radio" name="platforms" value="pc"');
  expect(body).toContain('type="radio" name="platforms" value="all" checked');
  expect(body).toContain("Crossplay (PS5 · Xbox · PC)");
  expect(body).toContain("Find games");
});

it("restores a shared game selection and preserves the platform when browsing again", () => {
  const { games } = dataFor(`${path}?platforms=all`);
  const { pickerHref } = games.find(({ slug }) => slug === "helldivers-2");
  const data = dataFor(pickerHref);
  expect(data).toMatchObject({
    platforms: "all",
    selected: { slug: "helldivers-2" },
    listHref: `${path}?platforms=all`,
  });
  const { body } = renderFixture({ data });
  expect(body).toMatch(/<h2[^>]*>Helldivers 2<\/h2>/);
  expect(body).toContain("Choose another game");
});

it("offers recovery when a shared game cannot play across the selected platforms", () => {
  const data = dataFor(`${path}?platforms=all&game=deep-rock-galactic`);
  expect(data.games).toEqual([]);
  expect(data.selected).toBeNull();
  const { body } = renderFixture({ data });
  expect(body).toContain("No matching games");
  expect(body).toContain(`href="${path}?platforms=all">See all matches for this choice`);
  expect(body).toContain(`href="${path}?platforms=pc">Show PC games`);
});
