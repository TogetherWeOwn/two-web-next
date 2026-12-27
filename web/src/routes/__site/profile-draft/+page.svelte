<script lang="ts">
import ProfileView from "#lib/ProfileView.svelte";
import type { PageProps } from "./$types";

let { data }: PageProps = $props();
</script>

<ProfileView
  member={data.page.member}
  stats={data.page.stats}
  isOwner
  isModerator={data.page.isModerator}
  appUrl={data.page.appUrl}
  errors={data.page.errors}
  values={data.page.values}
  statsDraftWarning
/>
