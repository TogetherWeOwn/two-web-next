export function stripHydrationMarkers(html) {
  let previous;
  do {
    previous = html;
    html = html.replace(/<!--\[[\d-]*-->|<!--\]-->/g, "");
  } while (html !== previous);
  return html;
}

export function normalizeSection(html) {
  return (
    stripHydrationMarkers(html)
      .replace(/=(?:""|"true")(?=[\s>])/g, "")
      // `>` escaping is serializer-owned (Hono emits &gt;, Svelte a bare >);
      // the security-relevant escapes (&amp;, &lt;, quotes) are pinned exactly.
      .replace(/&gt;/g, ">")
      .replace(/>\s+</g, "><")
      .trim()
  );
}

export function sectionOf(html, testid) {
  const pattern = new RegExp(`<section[^>]*data-testid="${testid}"[\\s\\S]*?<\\/section>`);
  const match = html.match(pattern);
  if (!match) throw new Error(`section ${testid} is missing`);
  return normalizeSection(match[0]);
}
