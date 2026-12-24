<script lang="ts">
import JsonLd from "#lib/JsonLd.svelte";
import EmberShell from "#lib/EmberShell.svelte";
import TimezonePlanner from "#lib/TimezonePlanner.svelte";
import { PLANNER_CANONICAL, plannerJsonLd } from "../../../../../src/seo-json-ld";
import {
  PLANNER_DESCRIPTION,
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

<EmberShell title={PLANNER_TITLE} description={PLANNER_DESCRIPTION} canonical={PLANNER_CANONICAL} theme="home">
  <TimezonePlanner plan={data.plan} />
  <JsonLd testid="site-jsonld" json={plannerJsonLd()} />
</EmberShell>
