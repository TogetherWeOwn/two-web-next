<script module lang="ts">
export const adminRouteIdContext = Symbol("admin route ID");

export function adminReadRetryHref(
  url: unknown,
  boundary: "admin" | "join-attempts",
): string | null {
  try {
    if (!(url instanceof URL)) return null;
    const { pathname, search } = url;
    if (typeof pathname !== "string" || typeof search !== "string") return null;
    const readPath =
      boundary === "join-attempts"
        ? /^\/admin\/join-attempts(?:\/[1-9][0-9]*)?$/
        : /^\/admin(?:\/(?:events(?:\/[a-zA-Z0-9_-]+)?|featured(?:\/[1-9][0-9]*)?|activity-log|reconciliation(?:\/[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12})?))?$/;
    if (
      !readPath.test(pathname) ||
      /\/(?:delete|destroy|logout|redispatch)(?:\/|$)/i.test(pathname)
    )
      return null;
    const href = pathname + search;
    if ((search !== "" && !search.startsWith("?")) || /[\\\u0000- \u007f#]/.test(href)) return null;
    return href;
  } catch {
    return null;
  }
}
</script>

<script lang="ts">
import { getContext, type Snippet } from "svelte";
import EmberFooter from "#lib/EmberFooter.svelte";
import EmberHeader from "#lib/EmberHeader.svelte";
import adminCss from "./admin.css?url&no-inline";
import shellCss from "./ember-shell.css?url&no-inline";

let {
  title,
  restoredWrite = false,
  watchAuth = true,
  audience = "moderators only",
  children,
}: {
  title: string;
  restoredWrite?: boolean;
  watchAuth?: boolean;
  audience?: string;
  children: Snippet;
} = $props();

const routeId = getContext<string | null | undefined>(adminRouteIdContext);
const pages = [
  ["/admin/events", "Events"],
  ["/admin/featured", "Featured"],
  ["/admin/join-attempts", "Join attempts"],
  ["/admin/activity-log", "Activity log"],
] as const;
const current = (href: string) =>
  routeId === href ? "page" : routeId?.startsWith(`${href}/`) ? "location" : undefined;
</script>

<svelte:head>
  <title>{title} — TWO admin</title>
  <meta name="robots" content="noindex, nofollow" />
  <link rel="stylesheet" href="/styles.css" />
  <link rel="stylesheet" href="/admin-rsvp-review.css" />
  <link rel="preload" href="/fonts/mona-sans-latin-wght.woff2" as="font" type="font/woff2" crossorigin="anonymous" />
  <link rel="stylesheet" href="/theme.css" />
  <link rel="stylesheet" href={shellCss} />
  <link rel="stylesheet" href={adminCss} />
  {#if watchAuth}<script src="/islands/auth-status.js" defer data-testid="auth-tab-sync"></script>{/if}
</svelte:head>

<div class="ember-shell base-theme kit-admin">
  <a class="skip-link" href="#main">Skip to content</a>
  <EmberHeader hideSignIn hideJoin />
  <div class="admin-bar">
    <div class="admin-bar-row">
      <a class="admin-home" href="/admin" aria-current={routeId === "/admin" ? "page" : undefined}>TWO admin</a>
      <nav aria-label="Administration">
        {#each pages as [href, label] (href)}<a {href} aria-current={current(href)}>{label}</a>{/each}
      </nav>
    </div>
  </div>
  <main id="main" tabindex="-1">
    {#if restoredWrite}<div role="status" tabindex="-1" data-testid="auth-error">You signed in again. Your earlier changes were not saved. Review and submit them again.</div>{/if}
    {@render children()}
  </main>
  <EmberFooter>
    {#snippet credit()}This page is for {audience}.{/snippet}
  </EmberFooter>
</div>
