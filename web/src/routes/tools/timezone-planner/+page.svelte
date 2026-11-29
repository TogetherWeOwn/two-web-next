<script lang="ts">
import JsonLd from "#lib/JsonLd.svelte";
import Shell from "#lib/Shell.svelte";
import { plannerJsonLd } from "../../../../../src/seo-json-ld";
import { PAGE_DESCRIPTIONS, PLANNER_CANONICAL } from "../../../../../src/seo";
import {
  PLANNER_MARKDOWN,
  PLANNER_STYLES,
  PLANNER_TITLE,
} from "../../../../../src/timezone-planner";
import type { PageProps } from "./$types";

let { data }: PageProps = $props();
</script>

<svelte:head>
  <link rel="alternate" type="text/markdown" title="Markdown version" href={PLANNER_MARKDOWN} />
  <link rel="stylesheet" href={PLANNER_STYLES} />
</svelte:head>

<Shell title={PLANNER_TITLE} description={PAGE_DESCRIPTIONS.timezonePlanner} canonical={PLANNER_CANONICAL} theme="home" hideAccount>
  {@html data.planner}
  <JsonLd testid="planner-jsonld" json={plannerJsonLd()} />
</Shell>
