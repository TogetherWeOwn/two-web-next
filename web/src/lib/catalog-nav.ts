import { getContext, setContext } from "svelte";

// The root layout shares the deploy-wide deals bit with the site footers, so
// every page can link /deals without threading a prop through each shell.
const key = Symbol("deals-linked");

export function provideDealsLink(linked: () => boolean): void {
  setContext(key, linked);
}

export function dealsLink(): () => boolean {
  return getContext<(() => boolean) | undefined>(key) ?? (() => false);
}
