<script lang="ts">
import "./ember-footer.css";
import { dealsLink } from "#lib/catalog-nav.ts";

const dealsLinked = dealsLink();
</script>

<footer class="ember-footer">
  <div class="footer-content">
    <p class="footer-copy">
      Together We Own · adult gaming community
      <span>© TWO Gaming LLC</span>
    </p>
    <nav aria-label="Footer">
      {#if dealsLinked()}<a href="/deals">Game deals</a>{/if}
      <a href="/about">About</a>
      <a href="/faq">FAQ</a>
      <a href="/rules">House rules</a>
      <a href="/privacy">Privacy</a>
      <a href="/terms">Terms</a>
    </nav>
  </div>
</footer>
