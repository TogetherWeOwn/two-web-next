import { Buffer } from "node:buffer";
import { Readable, Writable } from "node:stream";
import { parse } from "opentype.js";
import {
  type Bitmap,
  type Context,
  decodePNGFromStream,
  encodePNGToStream,
  make,
  registerFont,
} from "pureimage";
import type { Env } from "../../../../src/env";
import { exceedsByteLimit } from "../../../../src/http/length-limit";
import { twoAccent, twoRaised, twoText } from "../../../../vendor/design-kit/tokens";

const width = 1200;
const height = 630;
const inset = 80;
const titleWidth = width - 2 * inset;
const titleRows = 3;
const fontFamily = "GameShareMona";
const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });
const maxCachedImages = 16;
const maxCachedImageBytes = 128 * 1024;

let mark: Bitmap | undefined;
// Both brand assets are fixed for the isolate. The fresh published title selects the artwork.
const shareImages = new Map<string, Uint8Array<ArrayBuffer>>();

async function loadMark(
  assets: NonNullable<Env["ASSETS"]>,
  origin: string,
  loadFont: () => Promise<ArrayBuffer>,
): Promise<Bitmap> {
  if (mark) return mark;
  const [icon, typeface] = await Promise.all([
    assets.fetch(new URL("/icons/icon-192.png", origin)),
    loadFont(),
  ]);
  if (!icon.ok) throw new Error("Game share assets unavailable");
  const bitmap = await decodePNGFromStream(Readable.from([Buffer.from(await icon.arrayBuffer())]));
  // Register the parsed asset bytes directly so the Worker never opens a file.
  const parsedFont = parse(typeface);
  const registered = registerFont("mona-sans-semibold.ttf", fontFamily);
  registered.font = parsedFont;
  registered.loaded = true;
  mark = bitmap;
  return bitmap;
}

function titleLines(ctx: Context, title: string) {
  const fits = (line: string) => ctx.measureText(line).width <= titleWidth;
  const segments = Array.from(
    segmenter.segment(title.normalize("NFC").replace(/\s+/gu, " ").trim()),
    ({ segment }) => segment,
  );
  const lines: string[] = [];
  let start = 0;
  while (start < segments.length && lines.length < titleRows) {
    let end = start;
    let space = start;
    while (end < segments.length && fits(segments.slice(start, end + 1).join(""))) {
      if (segments[end] === " ") space = end;
      end += 1;
    }
    if (end < segments.length) {
      if (lines.length === titleRows - 1) {
        while (end > start && !fits(`${segments.slice(start, end).join("").trimEnd()}…`)) end -= 1;
        lines.push(`${segments.slice(start, end).join("").trimEnd()}…`);
        break;
      }
      if (space > start) end = space;
    }
    lines.push(segments.slice(start, end).join("").trimEnd());
    start = end + Number(segments[end] === " ");
  }
  return lines;
}

/** Render from the site's own assets and a title already cleared for publication. */
export async function renderGameShareImage(
  title: string,
  assets: NonNullable<Env["ASSETS"]>,
  origin: string,
  loadFont: () => Promise<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  const cached = shareImages.get(title);
  if (cached) {
    shareImages.delete(title);
    shareImages.set(title, cached);
    return cached.slice();
  }

  const icon = await loadMark(assets, origin, loadFont);
  const bitmap = make(width, height);
  const ctx = bitmap.getContext("2d");
  ctx.fillStyle = "#141117"; // Matches the existing brand icon's background.
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = twoRaised;
  ctx.fillRect(0, 178, width, 444);
  ctx.fillStyle = twoAccent;
  ctx.fillRect(0, height - 8, width, 8);
  ctx.drawImage(icon, inset, 56, 68, 68);
  ctx.fillStyle = twoText;
  ctx.font = `32px ${fontFamily}`;
  ctx.fillText("Together We Own", 168, 102);
  ctx.fillStyle = twoAccent;
  ctx.font = `24px ${fontFamily}`;
  ctx.fillText("Game catalog", inset, 248);
  ctx.fillStyle = twoText;
  ctx.font = `78px ${fontFamily}`;
  const lines = titleLines(ctx, title);
  const firstBaseline = 440 - (lines.length - 1) * 44;
  for (const [index, line] of lines.entries())
    ctx.fillText(line, inset, firstBaseline + 88 * index);

  const chunks: Buffer[] = [];
  await encodePNGToStream(
    bitmap,
    new Writable({
      write(chunk: Buffer, _encoding, done) {
        chunks.push(chunk);
        done();
      },
    }),
    { deflateLevel: 3 },
  );
  const png = new Uint8Array(Buffer.concat(chunks));
  // Keep completed bytes only so concurrent requests own their asset and stream work.
  if (!exceedsByteLimit(png.byteLength, maxCachedImageBytes) && !shareImages.has(title)) {
    shareImages.set(title, png.slice());
    if (shareImages.size > maxCachedImages) {
      const oldest = shareImages.keys().next();
      if (!oldest.done) shareImages.delete(oldest.value);
    }
  }
  return png;
}
