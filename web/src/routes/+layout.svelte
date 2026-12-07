<script lang="ts">
import "../app.css";
import "../lib/site-header.css";
import "../lib/site-ember.css";
import { provideDealsLink } from "#lib/catalog-nav.ts";
import type { LayoutProps } from "./$types";

// Shared Kit layout: pulls the Tailwind v4 pipeline and the single Open
// Lobby token file (src/app.css) into every Kit page. Per-page chrome
// (header, footer, metadata, skip link, active nav) stays in Shell.svelte so
// the archive parity harness can render pages directly.
let { children, data }: LayoutProps = $props();
provideDealsLink(() => data?.dealsLinked === true);
</script>

{@render children()}
