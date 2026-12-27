import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL, URL } from "node:url";
import { build } from "esbuild";
import { expect, it } from "vitest";

const root = fileURLToPath(new URL("../", import.meta.url));
const webRequire = createRequire(new URL("../web/package.json", import.meta.url));
const { compile } = webRequire("svelte/compiler") as {
  compile: (
    s: string,
    o: { generate: string; dev: boolean; filename: string },
  ) => {
    js: { code: string };
  };
};

const ENTRY = `import { render } from "svelte/server";
import CalendarCard from ${JSON.stringify(join(root, "web/src/lib/CalendarCard.svelte"))};
const event = { kind: "event", key: "a", eventKey: "a", title: "Night", titleSegments: null,
  zone: "UTC", startsAt: new Date("2030-06-01T18:00:00Z"), endsAt: null, location: null,
  description: null, passage: null, availability: { state: "open", text: "Spots open", ongoing: false },
  status: "published", game: null, host: "", goingCount: 1, goingOccupancy: 1, capacity: null };
const renderCard = (e, o = {}) => render(CalendarCard, { props: { e, isPast: false, member: false,
  inviteUrl: "https://discord.test/invite", loginReturnTo: "/events?page=2", ...o } }).body;
export const bodies = {
  visitor: renderCard(event),
  member: renderCard(event, { member: true }),
  memberOpen: renderCard({ ...event, rsvp: "open" }, { member: true }),
  memberGoing: renderCard({ ...event, rsvp: "going" }, { member: true }),
  memberWaitlisted: renderCard({ ...event, rsvp: "waitlisted" }, { member: true }),
  past: renderCard(event, { isPast: true }),
  cancelled: renderCard({ ...event, status: "cancelled", availability: null }),
  discord: renderCard({ ...event, kind: "discord", key: "discord-9" }),
  memberDiscord: renderCard({ ...event, kind: "discord", key: "discord-9" }, { member: true }),
  marks: renderCard({ ...event, titleSegments: [{ text: "<b>", match: false },
    { text: "Tom & ", match: true }, { text: "x", match: false }] }),
  emptyDescription: renderCard({ ...event, description: "" }),
  limitDescription: renderCard({ ...event, description: "😀".repeat(240) }),
  longDescription: renderCard({ ...event, description: "😀".repeat(241) }),
  passage: renderCard({ ...event, description: "😀".repeat(241),
    passage: [{ text: "matched & text", match: true }] }),
};`;

it("renders calendar card actions and escapes search spans", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "kit-calendar-card-"));
  try {
    const entry = join(scratch, "entry.mjs");
    const outfile = join(scratch, "bundle.mjs");
    writeFileSync(entry, ENTRY);
    await build({
      entryPoints: [entry],
      outfile,
      bundle: true,
      platform: "node",
      format: "esm",
      absWorkingDir: root,
      nodePaths: [join(root, "web/node_modules"), join(root, "node_modules")],
      plugins: [
        {
          name: "calendar-card-ssr",
          setup(plugin) {
            plugin.onLoad({ filter: /\.svelte$/ }, (args) => ({
              contents: compile(readFileSync(args.path, "utf8"), {
                generate: "server",
                dev: false,
                filename: args.path,
              }).js.code,
              loader: "js",
              resolveDir: dirname(args.path),
            }));
          },
        },
      ],
    });
    const { bodies: b } = (await import(pathToFileURL(outfile).href)) as {
      bodies: Record<string, string>;
    };
    expect(b.visitor).toContain('href="/auth/discord?next=%2Fevents%3Fpage%3D2"');
    expect(b.visitor).toContain('href="/e/a"');
    expect(b.visitor).toContain("Spots open");
    expect(b.member).not.toContain('data-testid="signin"');
    expect(b.member).not.toContain('data-testid="event-rsvp"');
    expect(b.memberOpen).toMatch(
      /<a href="\/e\/a" aria-label="RSVP: Night" data-testid="event-rsvp">RSVP<\/a>/,
    );
    expect(b.memberOpen).not.toContain('data-testid="event-own-rsvp"');
    expect(b.memberGoing).toMatch(/data-testid="event-own-rsvp"[^>]*>Going<\/span>/);
    expect(b.memberGoing).not.toContain('data-testid="event-rsvp"');
    expect(b.memberWaitlisted).toMatch(
      /data-status="waitlisted"[^>]*data-testid="event-own-rsvp"[^>]*>Waitlisted<\/span>/,
    );
    expect(b.past).not.toContain('data-testid="signin"');
    expect(b.cancelled).toContain('data-testid="event-cancelled"');
    expect(b.cancelled).not.toContain('href="/e/a"');
    expect(b.cancelled).not.toContain('data-testid="signin"');
    expect(b.discord).toContain('href="/join"');
    expect(b.discord).not.toContain("discord.test");
    expect(b.memberDiscord).toContain('href="https://discord.test/invite"');
    expect(b.discord).not.toContain('href="/e/a"');
    expect(b.marks).toMatch(
      /&lt;b(?:>|&gt;)(?:<!--[^>]*-->)*<mark>Tom &amp; <\/mark>(?:<!--[^>]*-->)*x/,
    );
    expect(b.marks).not.toContain("<b>");
    expect(b.emptyDescription).not.toContain('class="schedule-text"');
    expect(b.limitDescription).not.toContain("<details");
    expect(b.limitDescription).toContain("😀".repeat(240));
    expect(b.longDescription).toContain('<details class="schedule-text">');
    expect(b.longDescription).toContain(`${"😀".repeat(240)}…`);
    expect(b.longDescription).toContain("😀".repeat(241));
    expect(b.passage).toContain("<mark>matched &amp; text</mark>");
    expect(b.passage).toContain("😀".repeat(241));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}, 120000);
