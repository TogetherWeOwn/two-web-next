import { raw } from "hono/html";
import type { Child, FC, PropsWithChildren } from "hono/jsx";
import type { HeaderSession, Session } from "./env";
import { HOME_JOIN_RESULT_COPY, HOME_NOTICES } from "./home-copy";
import { LEAF_CRITICAL_CSS } from "./leaf-critical-css";
import { JoinNotice, JoinNoticeBar } from "./join-notice-view";
import type { JoinResult } from "./return-journey";
import { SITE_DESCRIPTION, shareImageUrl } from "./seo";

const SITE_NAME = "Together We Own";

export const SkipLink: FC = () => (
  <a class="skip-link" href="#main">
    Skip to content
  </a>
);

export const Layout: FC<
  PropsWithChildren<{
    title: string;
    canonical?: string;
    shareTitle?: string;
    shareDescription?: string | null;
    robots?: string;
    theme?: "home" | "event" | "content" | "join" | "profile" | "schedule" | "recovery";
    markdownAlternate?: string;
    head?: Child;
    inlineCriticalCss?: boolean;
  }>
> = ({
  title,
  canonical,
  shareTitle,
  shareDescription,
  robots,
  theme,
  markdownAlternate,
  head,
  inlineCriticalCss = theme === "content",
  children,
}) => (
  <>
    {raw("<!doctype html>")}
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        {theme && theme !== "content" ? (
          <link
            rel="preload"
            href="/fonts/mona-sans-latin-wght.woff2"
            as="font"
            type="font/woff2"
            crossorigin="anonymous"
          />
        ) : null}
        <meta name="theme-color" content="#15100f" />
        <link rel="manifest" href="/site.webmanifest" />
        <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
        <link rel="icon" href="/icons/icon-192.png" type="image/png" sizes="192x192" />
        <link rel="apple-touch-icon" href="/icons/apple-touch-icon.png" sizes="180x180" />
        {robots ? <meta name="robots" content={robots} /> : null}
        <title>{title}</title>
        <meta name="description" content={shareDescription || SITE_DESCRIPTION} />
        {canonical ? (
          <>
            <link rel="canonical" href={canonical} />
            <meta property="og:type" content="website" />
            <meta property="og:site_name" content={SITE_NAME} />
            <meta property="og:url" content={canonical} />
            <meta property="og:title" content={shareTitle ?? title} />
            {shareDescription ? (
              <meta property="og:description" content={shareDescription} />
            ) : null}
            <meta property="og:image" content={shareImageUrl(canonical)} />
            <meta property="og:image:alt" content="Together We Own community logo" />
            <meta name="twitter:card" content="summary_large_image" />
            <meta name="twitter:image" content={shareImageUrl(canonical)} />
            <meta name="twitter:title" content={shareTitle ?? title} />
            {shareDescription ? (
              <meta name="twitter:description" content={shareDescription} />
            ) : null}
          </>
        ) : null}
        <link
          rel="alternate"
          type="application/rss+xml"
          title={`${SITE_NAME} Events`}
          href="/events.rss"
        />
        {markdownAlternate ? (
          <link
            rel="alternate"
            type="text/markdown"
            title="Markdown version"
            href={markdownAlternate}
          />
        ) : null}
        {inlineCriticalCss ? (
          <style dangerouslySetInnerHTML={{ __html: LEAF_CRITICAL_CSS }} />
        ) : (
          <link rel="stylesheet" href="/styles.css" />
        )}
        {theme ? (
          <>
            {!inlineCriticalCss ? (
              <>
                <link rel="stylesheet" href="/theme-tokens.css" />
                <link rel="stylesheet" href="/theme.css" />
              </>
            ) : null}
            {theme === "event" ? <link rel="stylesheet" href="/event-theme.css" /> : null}
            {theme === "profile" ? <link rel="stylesheet" href="/profile-theme.css" /> : null}
            {theme === "schedule" ? <link rel="stylesheet" href="/schedule-theme.css" /> : null}
          </>
        ) : null}
        {head}
      </head>
      <body
        class={
          theme ? `base-theme ${theme === "home" ? "homepage-theme" : `${theme}-theme`}` : undefined
        }
      >
        <SkipLink />
        {children}
      </body>
    </html>
  </>
);

type HeaderCta = { href: string; label: string };

const signInUrl = (returnTo: string | null) =>
  returnTo ? `/auth/discord?next=${encodeURIComponent(returnTo)}` : "/auth/discord";

export const SiteHeader: FC<
  PropsWithChildren<{
    session?: Session | HeaderSession | null;
    active?: "home" | "events" | "event" | "leaderboard";
    loginReturnTo?: string | null;
    account?: boolean;
    joinAction?: boolean;
    cta?: HeaderCta;
    /** Turn off when `children` offer no way to join or sign in. */
    joinNotice?: boolean;
  }>
> = ({
  session,
  active,
  loginReturnTo = null,
  account = true,
  joinAction,
  cta,
  joinNotice = account && !session,
  children,
}) => (
  <>
    {joinNotice ? <JoinNoticeBar /> : null}
    <header class="bar site-header">
      <nav class="main-nav" aria-label="Primary">
        <a href="/" aria-current={active === "home" ? "page" : undefined}>
          Home
        </a>
        <a
          href="/events"
          aria-current={active === "events" ? "page" : active === "event" ? "location" : undefined}
        >
          Events
        </a>
        {session?.member ? (
          <a
            href="/leaderboards/members"
            aria-current={active === "leaderboard" ? "page" : undefined}
          >
            Leaderboard
          </a>
        ) : null}
      </nav>
      <a class="brand" href="/" aria-label="Together We Own homepage">
        <img src="/logo.svg" width="180" height="50" alt="Together We Own" />
      </a>
      {account ? (
        <nav class="header-account" aria-label="Account">
          {children ??
            (session ? (
              <form method="post" action="/logout">
                <span class="account-caption">Signed in</span>
                <span class="who">{session.username}</span>
                <button type="submit" class="link">
                  Sign out
                </button>
              </form>
            ) : (
              <div>
                <span class="account-caption">Welcome, guest</span>
                {cta ? (
                  <a class="btn" href={cta.href} data-testid="signin">
                    {cta.label}
                  </a>
                ) : joinAction ? (
                  <a class="btn" href="/join">
                    Join with Discord
                  </a>
                ) : (
                  <a class="btn" href={signInUrl(loginReturnTo)} data-testid="signin">
                    Sign in with Discord
                  </a>
                )}
              </div>
            ))}
        </nav>
      ) : null}
    </header>
  </>
);

export const SiteFooter: FC = () => (
  <footer>
    Together We Own · adult gaming community · <span>© TWO Gaming LLC</span>
    <nav aria-label="Site">
      <a href="/about">About</a> <a href="/faq">FAQ</a> <a href="/rules">House rules</a>{" "}
      <a href="/privacy">Privacy</a> <a href="/terms">Terms</a>
    </nav>
  </footer>
);

export const RecoveryShell: FC<
  PropsWithChildren<{
    title: string;
    headingId: string;
    code?: string;
    robots?: string;
    headerCta?: HeaderCta;
    supportingContent?: PropsWithChildren["children"];
  }>
> = ({ title, headingId, code, robots, headerCta, supportingContent, children }) => (
  <Layout title={`${title} — Together We Own`} robots={robots} theme="recovery">
    <SiteHeader cta={headerCta} />
    <main id="main" tabindex={-1}>
      <section class="hero recovery-hero" aria-labelledby={headingId}>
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
        {code ? (
          <p class="recovery-code" aria-hidden="true">
            {code}
          </p>
        ) : (
          <p class="strap">Let&apos;s get you back to the lobby</p>
        )}
        <h1 id={headingId}>{title}</h1>
        {children}
      </section>
      {supportingContent}
    </main>
    <SiteFooter />
  </Layout>
);

export type Notice =
  | "joined"
  | "already_member"
  | "join_failed"
  | "signin_failed"
  | "signin_denied"
  | "signin_unavailable"
  | null;

export const NOTICES: Record<Exclude<Notice, null>, string> = HOME_NOTICES;

export const JoinResultBanner: FC<{ result: JoinResult }> = ({ result }) => (
  <>
    {result === "added" ? null : <JoinNotice />}
    <p class="notice" role="status" data-testid="join-result">
      {result === "added" ? (
        <>{HOME_JOIN_RESULT_COPY.added}</>
      ) : (
        <>
          {HOME_JOIN_RESULT_COPY.alreadyInServer}{" "}
          <a href="/discord" data-testid="reinvite-link">
            {HOME_JOIN_RESULT_COPY.reinvite}
          </a>
        </>
      )}
    </p>
  </>
);

export const JOIN_HREF = "/join";

const leafMarkdownAlternate = (canonical: string): string | undefined => {
  try {
    return `${new URL(canonical).pathname}.md`;
  } catch {
    return undefined;
  }
};

export const Leaf: FC<
  PropsWithChildren<{
    title: string;
    canonical: string;
    description?: string;
    headingId: string;
    heading: string;
    inlineCriticalCss?: boolean;
  }>
> = ({ title, canonical, description, headingId, heading, inlineCriticalCss, children }) => (
  <Layout
    title={title}
    canonical={canonical}
    shareDescription={description}
    theme="content"
    inlineCriticalCss={inlineCriticalCss}
    markdownAlternate={leafMarkdownAlternate(canonical)}
  >
    <SiteHeader joinAction />
    <main id="main" tabindex={-1}>
      <div class="content-layout">
        <nav class="content-nav" aria-label="Community information">
          <a href="/about" aria-current={headingId === "about-heading" ? "page" : undefined}>
            About
          </a>
          <a href="/faq" aria-current={headingId === "faq-heading" ? "page" : undefined}>
            FAQ
          </a>
          <a href="/rules" aria-current={headingId === "rules-heading" ? "page" : undefined}>
            House rules
          </a>
          <a href="/privacy" aria-current={headingId === "privacy-heading" ? "page" : undefined}>
            Privacy
          </a>
        </nav>
        <section class="content-page" aria-labelledby={headingId}>
          <h1 id={headingId}>{heading}</h1>
          {children}
        </section>
      </div>
    </main>
    <SiteFooter />
  </Layout>
);
