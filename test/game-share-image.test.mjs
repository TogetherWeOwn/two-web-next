import { readFile } from "node:fs/promises";
import sharp from "sharp";
import { expect, it, vi } from "vitest";
import { renderGameShareImage } from "../web/src/lib/server/game-share-image.ts";

it("renders different 1200×630 PNGs from catalog titles using only brand assets", async () => {
  const origin = "https://example.test";
  const fetch = vi.fn(async (url) => {
    expect(url.origin).toBe(origin);
    const file = new URL(`../public${url.pathname}`, import.meta.url);
    return new Response(new Uint8Array(await readFile(file)));
  });
  const font = new URL("../web/src/lib/server/mona-sans-semibold.ttf", import.meta.url);
  const loadFont = vi.fn(async () => new Uint8Array(await readFile(font)).buffer);
  const first = await renderGameShareImage("Héldivers & Friends", { fetch }, origin, loadFont);
  const second = await renderGameShareImage("100% Orange Juice", { fetch }, origin, loadFont);
  expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([`${origin}/icons/icon-192.png`]);
  expect(loadFont).toHaveBeenCalledOnce();
  for (const png of [first, second]) {
    expect(await sharp(png).metadata()).toMatchObject({ format: "png", width: 1200, height: 630 });
  }
  const titlePixels = (png) =>
    sharp(png).extract({ left: 80, top: 280, width: 1040, height: 260 }).raw().toBuffer();
  expect((await titlePixels(first)).equals(await titlePixels(second))).toBe(false);
});
