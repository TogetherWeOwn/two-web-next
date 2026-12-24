<script lang="ts">
import { JOIN_NOTICE } from "../../../src/join-notice";
</script>

<!-- Svelte twin of src/join-notice-view.tsx. Place it directly before the action, never inside it. -->
<p class="join-notice" data-join-notice>{JOIN_NOTICE.lead}<a href={JOIN_NOTICE.terms.href}>{JOIN_NOTICE.terms.label}</a>{JOIN_NOTICE.and}<a href={JOIN_NOTICE.privacy.href}>{JOIN_NOTICE.privacy.label}</a>{JOIN_NOTICE.end}</p>
