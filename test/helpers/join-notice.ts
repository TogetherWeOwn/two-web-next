import type { DefaultTreeAdapterMap } from "parse5";
import { parseRenderedPage } from "../../ci/rendered-page.mjs";
import { JOIN_NOTICE } from "../../src/join-notice";

type Node = DefaultTreeAdapterMap["node"];
type Element = DefaultTreeAdapterMap["element"];

const { lead, terms, and, privacy, end } = JOIN_NOTICE;
export const NOTICE_TEXT = `${lead}${terms.label}${and}${privacy.label}${end}`;

/** Any wording of the notice, so an old or edited copy is found too. */
const NOTICE = /agree to our \[?Terms of Use/g;

const INLINE = /^(a|b|code|em|i|span|strong|time)$/;
const isElement = (node: Node): node is Element => "tagName" in node;
const attr = (element: Element, name: string) =>
  element.attrs.find((entry) => entry.name === name)?.value;

export function countNotices(text: string): number {
  return text.replace(/\s+/g, " ").match(NOTICE)?.length ?? 0;
}

/** The text of the whole page, hidden menus included, and the links that lead into the server. */
export function readPage(html: string): { text: string; notices: number; invites: string[] } {
  const invites: string[] = [];
  const read = (node: Node): string => {
    if (isElement(node)) {
      if (/^(script|style|template|head)$/.test(node.tagName)) return "";
      const href = attr(node, "href") ?? "";
      if (/^\/discord([?#]|$)|^https:\/\/discord\.gg\//.test(href)) invites.push(href);
    }
    if ("value" in node) return node.value;
    if (!("childNodes" in node)) return "";
    const inner = node.childNodes.map(read).join("");
    return isElement(node) && !INLINE.test(node.tagName) ? ` ${inner} ` : inner;
  };
  const text = read(parseRenderedPage(html)).replace(/\s+/g, " ").trim();
  return { text, notices: countNotices(text), invites };
}

/** What stands between the end of the notice and the start of the "Join with Discord" button. */
export function betweenNoticeAndButton(html: string): string | undefined {
  const button = html.search(/<a\b[^>]*data-testid="join-oneclick"/);
  const start = html.lastIndexOf("data-join-notice", button);
  if (button < 0 || start < 0) return undefined;
  return html
    .slice(html.indexOf("</p>", start) + 4, button)
    .replace(/<!--.*?-->/gs, "")
    .replace(/<p class="join-actions">/, "")
    .trim();
}
