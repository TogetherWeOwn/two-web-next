import { getContext, setContext } from "svelte";

const key = Symbol("deals-linked");

export function provideDealsLink(linked: () => boolean): void {
  setContext(key, linked);
}

export function dealsLink(): () => boolean {
  return getContext<(() => boolean) | undefined>(key) ?? (() => false);
}

// Server renders that bypass the root layout (the /events document is rendered
// from an endpoint) carry the same bit by passing this as svelte/server's
// `context` option.
export function dealsLinkContext(linked: boolean): Map<symbol, () => boolean> {
  return new Map([[key, () => linked]]);
}
