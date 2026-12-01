<script lang="ts">
import type { TransitionRefusal } from "../../../src/admin/error-pages";
import AdminShell from "./AdminShell.svelte";

let { heading, detail, recovery }: TransitionRefusal = $props();
</script>

<AdminShell title={heading} watchAuth={false}>
  <section>
    <h1>{heading}</h1>
    {#if detail}<p data-testid="error-detail">{detail}</p>{/if}
    <p>
      {#each recovery as link (link.href)}
        <a href={link.href}>{link.label}</a>{" · "}
      {/each}
      <a href="/admin">Back to the dashboard</a>
    </p>
  </section>
</AdminShell>
