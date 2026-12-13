<script lang="ts">
import "../app.css";
import "../lib/site-header.css";
import "../lib/site-ember.css";
import { provideDealsLink } from "#lib/catalog-nav.ts";
import type { LayoutProps } from "./$types";

let { children, data }: LayoutProps = $props();
provideDealsLink(() => data?.dealsLinked === true);
</script>

{@render children()}
