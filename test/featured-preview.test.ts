import { html as htmlSyntax, parse, type DefaultTreeAdapterMap } from "parse5";
import { describe, expect, it, vi, beforeAll, afterAll } from "vitest";
import { renderAdminPage, renderFeatured } from "./helpers/admin-pages";
import type { FeaturedRow } from "../src/admin/store";
import { currentlyVisible, featuredStatus, type FeaturedWindow } from "../src/featured-status";
import { htmlText } from "./helpers/html-text";
import { renderHome } from "./helpers/home-page";
import { attr, elements } from "./helpers/kit-edit-controls";

const now = new Date("2026-09-30T20:00:00Z");
const before = new Date(now.getTime() - 1);
const after = new Date(now.getTime() + 1);
const appUrl = "https://next.example.test";
beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
});
afterAll(() => {
  vi.useRealTimers();
});
const row: FeaturedRow = {
  id: 1,
  legacyId: null,
  title: "Friday games",
  body: "Bring a friend.\nEveryone is welcome.",
  url: "https://example.test/games",
  imageUrl: "https://cdn.discordapp.com/photo.jpg",
  imageAlt: "Friends playing together",
  isPublished: true,
  position: 0,
  startsAt: before,
  endsAt: after,
  createdBy: "moderator",
  createdAt: before,
  updatedAt: before,
};
const states = [
  ["live", { isPublished: true, startsAt: before, endsAt: after }],
  ["scheduled", { isPublished: true, startsAt: after, endsAt: null }],
  ["expired", { isPublished: true, startsAt: null, endsAt: before }],
  ["unpublished", { isPublished: false, startsAt: before, endsAt: after }],
] as const;
const edit = (
  saved: FeaturedRow,
  values: Record<string, unknown> = {},
  errors: Record<string, string> = {},
  imageHosts?: string,
) =>
  renderAdminPage({
    kind: "featured-form",
    row: { ...saved, startsAtText: null, endsAtText: null },
    values,
    errors,
    appUrl,
    imageHosts,
  });
const home = (saved: FeaturedRow, imageHosts?: string) =>
  renderHome({
    session: null,
    notice: null,
    inviteUrl: "https://discord.gg/fixture",
    appUrl,
    imageHosts,
    counts: { memberCount: null, onlineCount: null, ranks: [] },
    upcomingEvents: [],
    eventsUnavailable: false,
    featured: [saved],
  });
const articles = (html: string) =>
  html.match(/<article\b[^>]*data-testid="featured-item"[\s\S]*?<\/article>/g);
const item = (saved: FeaturedRow) => articles(home(saved))![0]!;

function inlineCode(html: string): string[] {
  const nodes = elements(parse(html, { scriptingEnabled: false, sourceCodeLocationInfo: true }));
  for (const node of nodes) {
    if (node.tagName === "template" && node.namespaceURI === htmlSyntax.NS.HTML) {
      elements((node as DefaultTreeAdapterMap["template"]).content, nodes);
    }
  }
  return nodes.flatMap((node) => {
    const attributes = node.attrs
      .filter(({ name }) => name === "style" || name.startsWith("on"))
      .map(({ name }) => `<${node.tagName}> ${name}`);
    const externalIsland =
      attr(node, "src")?.startsWith("/islands/") &&
      node.childNodes.length === 0 &&
      node.sourceCodeLocation?.endTag;
    if (node.tagName === "style" || (node.tagName === "script" && !externalIsland)) {
      attributes.push(`<${node.tagName}>`);
    }
    return attributes;
  });
}

describe("featured publish-window status", () => {
  it.each(states)(
    "%s badge reports eligibility independently of the saved preview",
    async (status, window) => {
      const saved = { ...row, ...window };
      expect(featuredStatus(saved, now)).toBe(status);
      expect(currentlyVisible(saved, now)).toBe(status === "live");
      const table = await renderFeatured([saved], {}, now);
      expect(table).toContain(`data-status="${status}">${status}</span>`);
      expect(edit(saved)).toContain(`data-status="${status}">${status}</span>`);
      expect(edit(saved)).toContain('data-testid="featured-item"');
    },
  );

  it.each([
    { startsAt: null, endsAt: null },
    { startsAt: now, endsAt: null },
    { startsAt: before, endsAt: after },
    { startsAt: now, endsAt: after },
  ])("includes open bounds and the exact start instant: %j", (bounds) => {
    expect(featuredStatus({ ...row, ...bounds }, now)).toBe("live");
  });

  it.each([null, before, now])(
    "excludes the exact end instant with start %s, matching the homepage query",
    (startsAt) => {
      const saved = { ...row, startsAt, endsAt: now };
      expect(featuredStatus(saved, now)).toBe("expired");
      expect(currentlyVisible(saved, now)).toBe(false);
      expect(edit(saved)).not.toContain('data-testid="featured-preview-hidden"');
      expect(articles(edit(saved))).toEqual([item(saved)]);
    },
  );

  it.each([
    { startsAt: null, endsAt: null },
    { startsAt: after, endsAt: null },
    { startsAt: null, endsAt: before },
  ])("the publish toggle wins over every window: %j", (bounds) => {
    const window: FeaturedWindow = { ...bounds, isPublished: false };
    expect(featuredStatus(window, now)).toBe("unpublished");
    expect(currentlyVisible(window, now)).toBe(false);
  });

  it("preserves filters and last-changed times alongside status badges", async () => {
    const filtered = {
      published: "1",
      q: "Friday",
      sort: "updated_at",
      order: "desc",
    };
    const html = await renderFeatured([row], filtered, now);
    expect(html).toContain('name="q" type="search" value="Friday"');
    expect(html).toContain('value="1" selected');
    expect(html).toContain('<th scope="col">Status</th>');
    expect(html).toContain('data-status="live">live</span>');
    expect(html).toContain(`<time datetime="${row.updatedAt.toISOString()}">`);
    const empty = await renderFeatured([], filtered, now);
    expect(empty).toContain('colspan="5" data-testid="featured-empty"');
    expect(empty).toContain("No featured content matches these filters.");
  });

  it("keeps the native table in a named keyboard-focusable scroll region with complete UTC bounds", async () => {
    const html = await renderFeatured([row], {}, now);
    expect(html).toContain(
      'class="featured-table-scroll" role="region" aria-label="Featured content list" aria-describedby="featured-scroll-hint" tabindex="0"',
    );
    expect(html).toContain(
      'id="featured-scroll-hint">Scroll horizontally to see all columns on smaller screens.',
    );
    expect(html).toContain(
      `<span class="featured-window-bound"><time datetime="${before.toISOString()}">${before.toISOString()}</time></span>`,
    );
    expect(html).toContain(
      `<span class="featured-window-bound">→ <time datetime="${after.toISOString()}">${after.toISOString()}</time></span>`,
    );
    expect(html).toContain('href="/admin/featured/1">Friday games</a>');
    expect(html.match(/<th\b/g)).toHaveLength(5);
    expect(html.match(/<time\b/g)).toHaveLength(3);
    const open = await renderFeatured([{ ...row, startsAt: null, endsAt: null }], {}, now);
    expect(open).toContain('<span class="featured-window-bound">—</span>');
    expect(open).toContain('<span class="featured-window-bound">→ —</span>');
  });

  it("captures one clock for every row in the table and adds the bounded-width table class", async () => {
    const html = await renderFeatured([row, { ...row, id: 2 }], {}, now);
    expect(html.match(/data-status="live"/g)).toHaveLength(2);
    expect(html).toContain('class="admin-table featured-table"');
  });
});

describe("featured SSR preview", () => {
  it("is byte-identical to the actual homepage article for the same saved row", () => {
    const publicItem = item(row);
    expect(articles(home(row))).toHaveLength(1);
    expect(articles(edit(row))).toEqual([publicItem]);
    expect(publicItem).toContain('alt="Friends playing together"');
    expect(publicItem).toContain('href="https://example.test/games"');
    expect(publicItem).toContain("Bring a friend.\nEveryone is welcome.");
  });

  it("preserves long saved content in the scoped wrapping preview without changing the homepage article", () => {
    const saved = {
      ...row,
      title: "a".repeat(255),
      body: `https://example.test/${"a".repeat(400)}`,
    };
    const html = edit(saved);
    expect(html).toContain('class="ember-shell base-theme kit-admin"');
    expect(html).toContain('class="featured-form featured-editor"');
    expect(html).toContain('class="featured-preview"');
    expect(articles(html)).toEqual(articles(home(saved)));
    expect(articles(html)?.[0]).toContain(saved.title);
    expect(articles(html)?.[0]).toContain(`<p>${saved.body}</p>`);
    expect(inlineCode(html)).toEqual([]);
  });

  it.each(states.filter(([status]) => status !== "live"))(
    "previews saved %s items",
    (_status, window) => {
      const saved = { ...row, ...window };
      expect(edit(saved)).not.toContain('data-testid="featured-preview-hidden"');
      expect(articles(edit(saved))).toEqual([item(saved)]);
    },
  );

  it("labels the last-saved preview, including after an invalid submitted edit", () => {
    const html = edit(
      row,
      { title: "Unsaved headline", url: "javascript:alert(1)" },
      { url: "Use http(s)." },
    );
    expect(html).toContain("Last saved content");
    expect(htmlText(html)).toContain("Save changes to refresh this preview");
    expect(html).toContain(`<time datetime="${now.toISOString()}">`);
    expect(html).toContain('data-testid="form-errors"');
    expect(articles(html)).toEqual([item(row)]);
  });

  it("does not imply a saved preview on a new form", () => {
    expect(
      renderAdminPage({ kind: "featured-form", values: {}, errors: {}, appUrl }),
    ).not.toContain('data-testid="featured-preview"');
  });

  it("renders a minimal card without optional content", () => {
    const html = item({ ...row, body: null, url: null, imageUrl: null, imageAlt: null });
    expect(html).toContain("<h3>Friday games</h3>");
    expect(html).not.toMatch(/<(?:a|img|p)\b/);
  });

  it("escapes content and uses the homepage's image-description fallback", () => {
    const html = item({
      ...row,
      title: '<script>alert("x")</script>',
      body: "<b>Not HTML</b>",
      url: null,
      imageUrl: "data:image/svg+xml,evil",
    });
    expect(htmlText(html)).toContain('<script>alert("x")</script>');
    expect(htmlText(html)).toContain("<b>Not HTML</b>");
    expect(html).not.toMatch(/<(?:script|img|a)\b/);
    expect(item({ ...row, imageAlt: null })).toContain('alt="Friday games"');
  });

  it.each([
    ["https://cdn.discordapp.com/photo.jpg", undefined, "https://cdn.discordapp.com/photo.jpg"],
    [
      "https://images.unsplash.com/photo.jpg",
      "images.unsplash.com",
      "https://images.unsplash.com/photo.jpg",
    ],
    ["https://images.unsplash.com/photo.jpg", undefined, null],
    ["https://next.example.test/photo.jpg", undefined, "/photo.jpg"],
    ["https://images.example.test/photo.jpg", undefined, null],
    ["http://cdn.discordapp.com/photo.jpg", undefined, null],
  ])("shares homepage image rendering policy for %s (hosts: %s)", (imageUrl, imageHosts, src) => {
    const saved = { ...row, imageUrl };
    const preview = articles(edit(saved, {}, {}, imageHosts));
    expect(preview).toHaveLength(1);
    expect(preview).toEqual(articles(home(saved, imageHosts)));
    if (src) expect(preview![0]).toContain(`src="${src}"`);
    else expect(preview![0]).not.toContain("<img");
  });

  it("has no inline script, stylesheet, style attribute or event handlers", async () => {
    for (const html of [edit(row), await renderFeatured([row], {}, now), item(row)]) {
      expect(inlineCode(html)).toEqual([]);
    }
    expect(edit(row)).toContain('<link rel="stylesheet" href="/styles.css"/>');
  });

  it("allows empty external island scripts while reporting inline code in parsed markup", () => {
    expect(inlineCode('<script src="/islands/fixture.js"></script>')).toEqual([]);
    expect(
      inlineCode(
        '<script src="/islands/fixture.js" ONLOAD="">inline</script>' +
          '<template><STYLE></STYLE><div STYLE=""></div></template>',
      ),
    ).toEqual(["<script> onload", "<script>", "<style>", "<div> style"]);
  });
});
