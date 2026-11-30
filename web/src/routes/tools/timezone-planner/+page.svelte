<script lang="ts">
import Shell from "#lib/Shell.svelte";
import { PLANNER_STYLES, PLANNER_TITLE } from "../../../../../src/timezone-planner";
import type { PageProps } from "./$types";

let { data }: PageProps = $props();
</script>

<svelte:head>
  <link rel="stylesheet" href={PLANNER_STYLES} />
</svelte:head>

<Shell title={PLANNER_TITLE} theme="home" hideAccount>
  {@html data.planner}
</Shell>
