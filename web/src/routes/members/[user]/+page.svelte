<script lang="ts">
import ProfileView from "#lib/ProfileView.svelte";
import type { PageProps } from "./$types";

let { data, form }: PageProps = $props();
</script>

<ProfileView
  member={data.member}
  stats={data.stats}
  isOwner={data.isOwner}
  isModerator={data.isModerator}
  appUrl={data.appUrl}
  joinResult={data.joinResult}
  sharedGames={data.sharedGames}
  restoredWrite={data.restoredWrite}
  errors={form?.errors}
  values={form?.values}
  statsDraftWarning={form?.values !== undefined}
/>
