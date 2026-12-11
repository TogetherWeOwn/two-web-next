<script lang="ts">
import Shell from "#lib/Shell.svelte";
import { kitErrorCopy, type KitErrorStatus } from "../../../src/kit-errors";

let {
  code,
  inviteUrl,
  supportReference,
  adminBack,
  offerUnavailable = false,
}: {
  code: KitErrorStatus;
  inviteUrl: string;
  // Validated request id from page data. Optional: without one the shell
  // omits the reference block blank-safe, exactly as before.
  supportReference?: string;
  adminBack?: { href: string; label: string } | null;
  offerUnavailable?: boolean;
} = $props();

const recoverOffer = $derived(code === 404 && offerUnavailable);
const copy = $derived(
  recoverOffer
    ? {
        code: "404",
        title: "This offer is no longer available",
        lead: "Browse current game deals for other verified offers.",
      }
    : kitErrorCopy(code),
);

// Outage headers point at the Discord invite, never the OAuth start:
// during a store outage or throttle the sign-in round trip is dead, so the
// header carries Hono's cta-branch contract instead (src/page-shell.tsx:
// guest caption plus an invite "Open Discord" link on data-testid="signin").
// 400/404/410/422 keep the default sign-in header — OAuth is alive there.
const OUTAGE_CODES: KitErrorStatus[] = [403, 429, 500, 503];
const isOutage = $derived(OUTAGE_CODES.includes(code));
</script>

{#snippet outageAccount()}
  <div>
    <span class="account-caption">Welcome, guest</span>
    <a class="btn" href={inviteUrl} data-testid="signin">Open Discord</a>
  </div>
{/snippet}

{#snippet eventSearch()}
  <form action="/events" method="get" role="search" class="error-events-search">
    <label for="error-events-search">Search events</label>
    <div>
      <input
        id="error-events-search"
        name="q"
        type="search"
        placeholder="Search events…"
        autocomplete="off"
        data-testid="error-events-search"
      />
      <button type="submit" class="btn" data-testid="error-events-search-submit">
        Search events
      </button>
    </div>
  </form>
{/snippet}

<Shell
  title={copy.title}
  robots="noindex, nofollow"
  theme="home"
  accountChrome={isOutage ? outageAccount : undefined}
>
  <section class="hero recovery-hero" aria-labelledby="error-heading">
    <div class="hero-detail hero-detail-left" aria-hidden="true">
      <span></span>
      <span></span>
      <span></span>
    </div>
    <div class="hero-detail hero-detail-right" aria-hidden="true">
      <span></span>
      <span></span>
      <span></span>
    </div>
    <p class="recovery-code" aria-hidden="true">{copy.code}</p>
    <h1 id="error-heading">{copy.title}</h1>
    <p class="lead">{copy.lead}</p>
    {#if recoverOffer}
      <p class="recovery-actions">
        <a class="btn" href="/deals">Browse current deals</a>
      </p>
    {:else if code === 404}
      <!-- 404 -->
      <p class="recovery-actions">
        <a class="btn" href="/auth/discord" data-testid="error-join">Join with Discord</a>
        <a href="/" data-testid="error-home">Back to the homepage</a>
      </p>
      <p><a href="/events" data-testid="error-all-events">Browse all events</a></p>
      <!-- Static recovery: the EventMissing search form, copied verbatim. No
        loader, session or database reads — suggestions stay Hono-only. -->
      {@render eventSearch()}
    {:else if code === 400 || code === 410}
      <!-- 400/410 share recovery links; each keeps its status-specific copy. -->
      <p class="recovery-actions">
        <a class="btn" href="/events" data-testid="error-events">Browse all events</a>
        <a href="/" data-testid="error-home">Back to the homepage</a>
      </p>
      <!-- Same static search form as the 404 block above. -->
      {@render eventSearch()}
    {:else if code === 422}
      <!-- 422: an overlong search renders the Hono notice copy, never outage
           copy, with the same way back to events the Hono notice offers. -->
      <p class="recovery-actions">
        <a class="btn" href="/events" data-testid="error-events">Back to events</a>
        <a href="/" data-testid="error-home">Back to the homepage</a>
      </p>
    {:else if code === 403}
      <!-- 403 names the join-to-unlock path; re-signing in cannot mint the member bit. -->
      <p class="recovery-actions">
        <a class="btn" href="/join" data-testid="error-join-unlock">Join to unlock member pages</a>
        <a href={inviteUrl} data-testid="error-invite" rel="noopener">
          Use the Discord invite instead
        </a>
        <a href="/" data-testid="error-home">Back to the homepage</a>
      </p>
    {:else if code === 429 || code === 500}
      <!-- These statuses share invite recovery, not their headings or lead copy.
           A throttled admin write additionally names the refused form. -->
      {#if adminBack}
        <p class="admin-back-note">Your submission was not saved. Reopen the form and try again.</p>
      {/if}
      <p class="recovery-actions">
        {#if adminBack}
          <a href={adminBack.href} data-testid="error-admin-back">{adminBack.label}</a>
        {/if}
        <a class="btn" href={inviteUrl} data-testid="error-invite" rel="noopener">
          Use the Discord invite instead
        </a>
        <a href="/" data-testid="error-home">Back to the homepage</a>
      </p>
    {:else}
      <!-- 503: We will be right back -->
      <p class="recovery-actions">
        <a class="btn" href={inviteUrl} data-testid="error-invite" rel="noopener">
          Use the Discord invite instead
        </a>
        <a href="/" data-testid="error-retry">Back to the homepage</a>
      </p>
    {/if}
    {#if supportReference}
      <!-- Hono SupportReference conventions (src/error-pages.tsx): the same
        paragraph class, visible copy and code testid, so the moderator
        guide's "use the response's support reference" holds on Kit pages. -->
      <p class="support-reference">
        Support reference: <code data-testid="error-support-reference">{supportReference}</code>
      </p>
    {/if}
  </section>
</Shell>
