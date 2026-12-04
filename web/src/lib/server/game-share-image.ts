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

const width = 1200;
const height = 630;
const inset = 80;
const titleWidth = width - 2 * inset;
const titleRows = 3;
const fontFamily = "GameShareMona";
const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });

let mark: Bitmap | undefined;

async function loadMark(assets: NonNullable<Env["ASSETS"]>, origin: string): Promise<Bitmap> {
  if (mark) return mark;
  const [icon, font] = await Promise.all([
    assets.fetch(new URL("/icons/icon-192.png", origin)),
    assets.fetch(new URL("/fonts/mona-sans-semibold.ttf", origin)),
  ]);
  if (!icon.ok || !font.ok) throw new Error("Game share assets unavailable");
  const [logo, typeface] = await Promise.all([icon.arrayBuffer(), font.arrayBuffer()]);
  const bitmap = await decodePNGFromStream(Readable.from([Buffer.from(logo)]));
  // Register the parsed asset bytes directly so the Worker never opens a file.
  const parsedFont = parse(typeface);
  const registered = registerFont("/fonts/mona-sans-semibold.ttf", fontFamily);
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
): Promise<Uint8Array<ArrayBuffer>> {
  const icon = await loadMark(assets, origin);
  const bitmap = make(width, height);
  const ctx = bitmap.getContext("2d");
  ctx.fillStyle = "#141117"; // Matches the existing brand icon's background.
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = "#241c19"; // Ember raised surface
  ctx.fillRect(0, 178, width, 444);
  ctx.fillStyle = "#ff9c36"; // Ember accent
  ctx.fillRect(0, height - 8, width, 8);
  ctx.drawImage(icon, inset, 56, 68, 68);
  ctx.fillStyle = "#f6f1ea"; // Ember ink
  ctx.font = `32px ${fontFamily}`;
  ctx.fillText("Together We Own", 168, 102);
  ctx.fillStyle = "#ff9c36";
  ctx.font = `24px ${fontFamily}`;
  ctx.fillText("Game catalog", inset, 248);
  ctx.fillStyle = "#f6f1ea";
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
  return new Uint8Array(Buffer.concat(chunks));
}
