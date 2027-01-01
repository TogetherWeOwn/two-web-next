import { afterAll } from "vitest";
import { withoutSvelteMarkers } from "./html-text";
import { createKitSsrRenderer } from "./kit-ssr-render";

const { renderPage, cleanup } = await createKitSsrRenderer("web/src/lib/ProfileView.svelte");
afterAll(cleanup);

export const renderProfile = (props: Record<string, unknown>) =>
  withoutSvelteMarkers(renderPage({}, props));
