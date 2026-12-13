import { getContext, setContext } from "svelte";

const key = Symbol("deals-linked");

export function provideDealsLink(linked: () => boolean): void {
  setContext(key, linked);
}

export function dealsLink(): () => boolean {
  return getContext<(() => boolean) | undefined>(key) ?? (() => false);
}

export function dealsLinkContext(linked: boolean): Map<symbol, () => boolean> {
  return new Map([[key, () => linked]]);
}
