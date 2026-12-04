import { readFile } from "node:fs/promises";
import sharp from "sharp";
import { expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { renderGameShareImage } from "../src/games/share-image";

it("renders different 1200×630 PNGs from catalog titles using only brand assets", async () => {
  const origin = "https://example.test";
  const fetch = vi.fn<NonNullable<Env["ASSETS"]>["fetch"]>(async (input) => {
    const url = new URL(input instanceof Request ? input.url : input);
    expect(url.origin).toBe(origin);
    const file = new URL(`../public${url.pathname}`, import.meta.url);
    return new Response(new Uint8Array(await readFile(file)));
  });
  const first = await renderGameShareImage("Héldivers & Friends", { fetch }, origin);
  const second = await renderGameShareImage("100% Orange Juice", { fetch }, origin);
  expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
    `${origin}/icons/icon-192.png`,
    `${origin}/fonts/mona-sans-semibold.ttf`,
  ]);
  for (const png of [first, second]) {
    expect(await sharp(png).metadata()).toMatchObject({ format: "png", width: 1200, height: 630 });
  }
  const titlePixels = (png: Uint8Array) =>
    sharp(png).extract({ left: 80, top: 280, width: 1040, height: 260 }).raw().toBuffer();
  expect((await titlePixels(first)).equals(await titlePixels(second))).toBe(false);
});
