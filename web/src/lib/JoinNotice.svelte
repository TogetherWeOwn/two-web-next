<script lang="ts">
import { JOIN_NOTICE } from "../../../src/join-notice";
</script>

<!-- Svelte twin of src/join-notice-view.tsx. Only the join page uses it. -->
<p data-join-notice>{JOIN_NOTICE.lead}<a href={JOIN_NOTICE.terms.href}>{JOIN_NOTICE.terms.label}</a>{JOIN_NOTICE.and}<a href={JOIN_NOTICE.privacy.href}>{JOIN_NOTICE.privacy.label}</a>{JOIN_NOTICE.end}</p>

<style>
  p { margin: 0 0 var(--space-4); color: var(--t2); font-size: .9375rem; line-height: 1.5; text-wrap: balance; }
  a { color: var(--t1); text-decoration: underline; }
</style>
