import type { FC } from "hono/jsx";
import { Layout } from "./page-shell";
import { canonicalUrl } from "./seo";

/** The header of /events and /join without its script: the menu opens through its link target. */
const PolicyHeader: FC<{ dealsLinked: boolean }> = ({ dealsLinked }) => (
  <header class="bar site-header ember-header" id="menu-sheet" data-kit-site-header>
    <a class="brand menu-brand" href="/" aria-label="Together We Own homepage">
      <img src="/logo.svg" width="180" height="50" alt="" />
    </a>
    <a class="ember-header-action ember-header-join ember-compact-join" href="/join">
      Join
    </a>
    <a
      class="menu-toggle"
      id="kit-menu"
      href="#menu-sheet"
      aria-label="Menu"
      aria-controls="kit-menu-panel"
    >
      <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true" focusable="false">
        <path
          d="M4 7h16M4 12h16M4 17h16"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
        />
      </svg>
    </a>
    <div class="menu-sheet" id="kit-menu-panel">
      <nav class="main-nav" aria-label="Primary">
        <a class="ember-menu-home" href="/">
          Home
        </a>
        <a href="/events">Events</a>
        {dealsLinked ? <a href="/deals">Game deals</a> : null}
        <a href="/about">About</a>
      </nav>
      <nav class="header-account" aria-label="Account">
        <a
          class="ember-header-action"
          href="/auth/discord"
          aria-label="Sign in with Discord"
          data-testid="signin"
        >
          Sign in
        </a>
        <a class="ember-header-action ember-header-join" href="/join">
          Join
        </a>
      </nav>
      <a class="menu-close" href="#kit-menu">
        Close menu
      </a>
    </div>
  </header>
);

const PolicyFooter: FC<{ dealsLinked: boolean }> = ({ dealsLinked }) => (
  <footer class="ember-footer">
    <div class="footer-content">
      <p class="footer-copy">
        Together We Own · adult gaming community <span>© TWO Gaming LLC</span>
      </p>
      <nav aria-label="Footer">
        {dealsLinked ? <a href="/deals">Game deals</a> : null}
        <a href="/about">About</a>
        <a href="/faq">FAQ</a>
        <a href="/rules">House rules</a>
        <a href="/privacy">Privacy</a>
        <a href="/terms">Terms</a>
      </nav>
    </div>
  </footer>
);

/** Privacy and Terms with the shared site header, footer and fonts. */
export const PolicyPage: FC<{
  appUrl: string;
  path: "/privacy" | "/terms";
  title: string;
  description: string;
  version: { name: "two-policy-version" | "two-terms-version"; number: string };
  headingId: string;
  testId: string;
  html: string;
  dealsLinked: boolean;
}> = ({ appUrl, path, title, description, version, headingId, testId, html, dealsLinked }) => (
  <Layout
    title={`${title} — Together We Own`}
    canonical={canonicalUrl(appUrl, path)}
    shareDescription={description}
    theme="policy"
    markdownAlternate={`${path}.md`}
    head={<meta name={version.name} content={version.number} />}
  >
    <PolicyHeader dealsLinked={dealsLinked} />
    <main id="main" tabindex={-1}>
      <article
        class="policy"
        aria-labelledby={headingId}
        data-testid={testId}
        dangerouslySetInnerHTML={{ __html: html }}
      />
    </main>
    <PolicyFooter dealsLinked={dealsLinked} />
  </Layout>
);
