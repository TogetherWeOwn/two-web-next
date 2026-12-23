import type { DefaultTreeAdapterMap } from "parse5";
import { parseRenderedPage } from "../../ci/rendered-page.mjs";
import { JOIN_NOTICE } from "../../src/join-notice";

type Node = DefaultTreeAdapterMap["node"];
type Element = DefaultTreeAdapterMap["element"];

const { lead, terms, and, privacy, end } = JOIN_NOTICE;
export const NOTICE_TEXT = `${lead}${terms.label}${and}${privacy.label}${end}`;

const isElement = (node: Node): node is Element => "tagName" in node;
const attr = (element: Element, name: string) =>
  element.attrs.find((entry) => entry.name === name)?.value;
const text = (node: Node): string =>
  "value" in node ? node.value : "childNodes" in node ? node.childNodes.map(text).join("") : "";

function anchors(node: Node, inside = false): Element[] {
  if (!("childNodes" in node)) return [];
  return node.childNodes.flatMap((child) => [
    ...(inside && isElement(child) && child.tagName === "a" ? [child] : []),
    ...anchors(child, inside),
  ]);
}

function isJoinHref(href: string): boolean {
  return (
    /^\/(join|discord|join\/discord|auth\/discord)([?#]|$)/.test(href) ||
    /^https:\/\/discord\.(gg|test)\//.test(href)
  );
}

/**
 * Walks a page in document order. Every join or sign-in link must follow a complete notice with no
 * heading and no landmark start in between; every notice must sit outside links and buttons.
 */
export function auditJoinNotices(html: string): {
  actions: string[];
  unnoticed: string[];
  notices: number;
} {
  const actions: string[] = [];
  const unnoticed: string[] = [];
  let notices = 0;
  let noticed = false;

  const visit = (node: Node, interactive: boolean) => {
    if (isElement(node)) {
      if (attr(node, "data-join-notice") !== undefined) {
        const links = anchors(node, true).map((link) => [text(link), attr(link, "href")]);
        const expected = [
          [terms.label, terms.href],
          [privacy.label, privacy.href],
        ];
        if (interactive) throw new Error("the join notice is inside a link or button");
        if (text(node) !== NOTICE_TEXT || JSON.stringify(links) !== JSON.stringify(expected))
          throw new Error(`incomplete join notice: ${text(node)}`);
        notices += 1;
        noticed = true;
        return;
      }
      if (/^(h[1-6]|main|footer)$/.test(node.tagName)) noticed = false;
      const href = node.tagName === "a" ? attr(node, "href") : undefined;
      if (href && isJoinHref(href)) {
        const label = `${text(node).trim().replace(/\s+/g, " ")} -> ${href}`;
        actions.push(label);
        if (!noticed) unnoticed.push(label);
      }
      interactive ||= node.tagName === "a" || node.tagName === "button";
    }
    if ("childNodes" in node) for (const child of node.childNodes) visit(child, interactive);
  };
  visit(parseRenderedPage(html), false);
  return { actions, unnoticed, notices };
}
