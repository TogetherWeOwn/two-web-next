export const POLICY_FILE = "content/privacy-policy-v18.md";
export const POLICY_VERSION = 18;

const escapeHtml = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function renderInline(src: string): string {
  return src
    .split("`")
    .map((segment, i) =>
      i % 2 === 1
        ? `<code>${escapeHtml(segment)}</code>`
        : escapeHtml(segment)
            .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
            .replace(/\[([^\]]+)\]\((\/[a-z-]+)\)/g, '<a href="$2">$1</a>')
            .replace(/\blegal@two\.gg\b/g, '<a href="mailto:$&">$&</a>'),
    )
    .join("");
}

function renderListItem(src: string): string {
  return `<li>${renderInline(src)}</li>`;
}

type Heading = { level: number; number?: number; label: string; id: string };

const HEADING = /^(#{2,3}) (?:(\d+)\. )?(.+)$/;

function parseHeading(line: string): Heading | null {
  const [, marks, number, label] = HEADING.exec(line) ?? [];
  if (!marks || !label) return null;
  // Links to a section keep working when its number changes.
  const id = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return { level: marks.length, number: number ? Number(number) : undefined, label, id };
}

/** The list supplies the section numbers, so the labels leave them out. */
function renderContents(headings: Heading[]): string {
  const link = ({ id, label }: Heading) => `<a href="#${id}">${renderInline(label)}</a>`;
  const sections: { heading: Heading; children: Heading[] }[] = [];
  for (const heading of headings) {
    if (heading.level === 2) sections.push({ heading, children: [] });
    else if (sections.length === 0) throw new Error(`"${heading.label}" has no section above it`);
    else sections[sections.length - 1]!.children.push(heading);
  }
  const items = sections.map(({ heading, children }, index) => {
    if (heading.number !== index + 1)
      throw new Error(`Section "${heading.label}" must be number ${index + 1}`);
    const nested = children.map((child) => `<li>${link(child)}</li>`).join("\n");
    return `<li>${link(heading)}${nested && `\n<ul>\n${nested}\n</ul>`}</li>`;
  });
  return `<nav class="policy-contents" aria-label="Contents">\n<ol>\n${items.join("\n")}\n</ol>\n</nav>`;
}

/** Title, date and contents list, then the text. */
export function renderPolicyPage(markdown: string, titleId: string): string {
  const [, title, date, body] = /^# (.+)\n\n(Last updated: .+)\n\n([\s\S]+)$/.exec(markdown) ?? [];
  if (!title || !date || !body) throw new Error("A policy starts with its title and date");
  const headings = body.split("\n").flatMap((line) => parseHeading(line) ?? []);
  const ids = headings.map(({ id }) => id);
  const repeated = ids.find((id, index) => id === titleId || ids.indexOf(id) !== index);
  if (repeated) throw new Error(`Two policy headings share the link #${repeated}`);
  return [
    `<h1 id="${titleId}">${renderInline(title)}</h1>`,
    `<p class="policy-date">${renderInline(date)}</p>`,
    renderContents(headings),
    "<hr>",
    renderPolicyMarkdown(body),
  ].join("\n");
}

export function renderPolicyMarkdown(markdown: string): string {
  const blocks: string[] = [];
  let paragraph: string[] = [];
  let list: string[] = [];

  const flushParagraph = () => {
    if (paragraph.length > 0) {
      blocks.push(`<p>${renderInline(paragraph.join("\n"))}</p>`);
      paragraph = [];
    }
  };
  const flushList = () => {
    if (list.length > 0) {
      blocks.push(`<ul>\n${list.map(renderListItem).join("\n")}\n</ul>`);
      list = [];
    }
  };

  for (const line of markdown.split("\n")) {
    const heading = parseHeading(line);
    if (line.trim() === "") {
      flushParagraph();
      flushList();
    } else if (heading) {
      flushParagraph();
      flushList();
      const text = renderInline(line.slice(heading.level + 1));
      blocks.push(`<h${heading.level} id="${heading.id}">${text}</h${heading.level}>`);
    } else if (line.startsWith("- ")) {
      flushParagraph();
      list.push(line.slice(2).trim());
    } else if (list.length > 0 && (line.startsWith("  ") || line.startsWith("\t"))) {
      list[list.length - 1] += ` ${line.trim()}`;
    } else {
      flushList();
      paragraph.push(line.trim());
    }
  }
  flushParagraph();
  flushList();
  return `${blocks.join("\n")}\n`;
}
