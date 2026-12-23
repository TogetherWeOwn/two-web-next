<script lang="ts">
import JoinNotice from "#lib/JoinNotice.svelte";
</script>

<section class="highlights" aria-labelledby="community-heading" data-testid="home-guest-intro">
  <div class="band-head">
    <h2 id="community-heading">What happens here.</h2>
    <p>Not a crowd. A place that knows your name.</p>
  </div>
  <ul class="hl" role="list" data-testid="home-highlights">
    <li>
      <p class="hl-cadence">18+</p>
      <h3>Grown-ups, mostly evenings</h3>
      <p>We've played together since the forum days. These days, you'll find us in voice, mostly in the evenings.</p>
    </li>
    <li>
      <p class="hl-cadence">Voice-first</p>
      <h3>Turn up, say hello</h3>
      <p>The community lives in voice. Small enough that people notice when you come back.</p>
    </li>
    <li>
      <p class="hl-cadence">Everyone starts as a Prospect</p>
      <h3>Trust and time, not grind</h3>
      <p>Show up a few times, play, and you become a Member. No tryout and no skill bar.</p>
    </li>
    <li>
      <p class="hl-cadence">5 XP per voice minute</p>
      <h3>Ranks from playing</h3>
      <p>Messages and voice time earn XP. At set levels the bot gives you a role reward, and it never takes one away.</p>
    </li>
  </ul>
  <section class="discord-preview" aria-labelledby="discord-heading">
    <h3 id="discord-heading">In the Discord</h3>
    <p>Visit the join page for the server preview and ways to join.</p>
    <JoinNotice />
    <p>
      <a href="/join#join-heading" data-testid="home-widget-link">View the Discord lobby</a>
      {" · "}
      <a href="/discord" data-testid="home-discord-invite">Open Discord</a>
    </p>
  </section>
</section>
