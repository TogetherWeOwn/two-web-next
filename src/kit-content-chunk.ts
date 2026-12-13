export function transformContentLeafChunk(html: string): string {
  const withoutStylesheets = html
    .replace(/<link\b[^>]*\brel\s*=\s*(["'])stylesheet\1[^>]*>\s*/gi, "")
    .replace(/<link\b[^>]*\bas\s*=\s*(["'])style\1[^>]*>\s*/gi, "");
  return withoutStylesheets.replace(/<body([^>]*)>/i, (match, attrs: string) => {
    const existing = /\bclass\s*=\s*(["'])(.*?)\1/i.exec(attrs);
    if (existing) {
      const quote = existing[1] ?? '"';
      const have = (existing[2] ?? "").split(/\s+/).filter(Boolean);
      const merged = [...have, "base-theme", "content-theme"]
        .filter((cls, i, all) => all.indexOf(cls) === i)
        .join(" ");
      return match.replace(existing[0], `class=${quote}${merged}${quote}`);
    }
    return `<body${attrs} class="base-theme content-theme">`;
  });
}
