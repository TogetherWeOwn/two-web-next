export const POLICY_FILE = "content/privacy-policy-v15.md";
export const POLICY_VERSION = 15;

const escapeHtml = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function renderInline(src: string): string {
  return src
    .split("`")
    .map((segment, i) =>
      i % 2 === 1
        ? `<code>${escapeHtml(segment)}</code>`
        : escapeHtml(segment).replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>"),
    )
    .join("");
}

function renderListItem(src: string): string {
  return `<li>${renderInline(src)}</li>`;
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
    if (line.trim() === "") {
      flushParagraph();
      flushList();
    } else if (line.startsWith("## ")) {
      flushParagraph();
      flushList();
      blocks.push(`<h2>${renderInline(line.slice(3).trim())}</h2>`);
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
