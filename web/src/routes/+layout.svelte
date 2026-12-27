<script lang="ts">
import "../app.css";
import { provideSite } from "#lib/site-context.ts";
import type { LayoutProps } from "./$types";

let { children, data }: LayoutProps = $props();
provideSite(() => ({
  dealsLinked: data?.dealsLinked === true,
  viewer: data?.viewer ?? null,
}));
</script>

{@render children()}
