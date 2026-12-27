<script lang="ts">
import Recovery from "#lib/Recovery.svelte";
import type { PageProps } from "./$types";

let { data }: PageProps = $props();
</script>

<Recovery
  title={data.title}
  message={data.message}
  retryUrl={data.retryUrl}
  retryLabel={data.retryLabel}
  supportReference={data.supportReference}
/>
