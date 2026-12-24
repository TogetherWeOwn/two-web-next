import { type DefaultTreeAdapterMap, defaultTreeAdapter as tree, parse } from "parse5";

/** Svelte's server output without the empty comments it adds for hydration. */
export const withoutSvelteMarkers = (html: string): string =>
  html.split(/<!--(?:\[[-!\d]*|\])?-->/).join("");

type Node = DefaultTreeAdapterMap["node"];

/** Rendered text of an HTML string: every tag reads as a space, comments read as nothing. */
export function htmlText(html: string): string {
  const parts: string[] = [];
  const walk = (node: Node) => {
    if (tree.isTextNode(node)) {
      parts.push(tree.getTextNodeContent(node));
      return;
    }
    if (tree.isCommentNode(node) || !("childNodes" in node)) return;
    const element = tree.isElementNode(node);
    if (element) parts.push(" ");
    const children = "content" in node ? node.content : node;
    for (const child of tree.getChildNodes(children)) walk(child);
    if (element) parts.push(" ");
  };
  walk(parse(html));
  return parts.join("").replace(/\s+/g, " ").trim();
}
