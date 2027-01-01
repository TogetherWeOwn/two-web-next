declare module "vitest" {
  export interface ProvidedContext {
    /** URL of the Svelte page bundle that test/global-site-pages.ts builds. */
    sitePages: string;
    kitApp: string;
  }
}

export {};
