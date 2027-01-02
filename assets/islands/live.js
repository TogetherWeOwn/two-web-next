import { ageLabel, LIVE_ISLAND, SOCKET_PATH } from "../../src/discord-live/page";

/**
 * Keeps an open page current. The socket only says that something this visitor
 * may see has changed. The page then fetches itself and updates every
 * `data-live` part, so the server stays the one place that decides what to show.
 */
const FIRST_RETRY_MS = 1_000;
const LAST_RETRY_MS = 30_000;
// The bot posts every 10 seconds and each post reaches every open page.
const SILENCE_MS = 45_000;
const FETCH_TIMEOUT_MS = 10_000;
// Without a socket the page checks for itself, at the slowest retry pace.
const POLL_AFTER_FAILURES = 3;
// A hide may change nothing else this page hears of, and the message about it can get lost. So
// names stay only while the site confirms them, and a page without names asks nothing extra.
const NAMES = "[data-live-names]";
const NAMES_MS = 30_000;

// One address may make 60 event reads a minute, and an event page spends up to three on each
// update. At this pace two open pages leave room to browse. Other pages spend none.
const REFRESH_GAP_MS = document.querySelector('[data-island="going-count"]') ? 8_000 : 0;

const all = (selector) => document.querySelectorAll(selector);
const now = () => performance.now();
const clearNames = () => {
  for (const names of all(NAMES)) names.remove();
};
const feed = document.querySelector("[data-live-rev]");
let shownRev = feed.dataset.liveRev;
let socket;
let failures = 0;
let retry;
let silence;
let fetching = false;
let wanted;
let askedAt = -REFRESH_GAP_MS;
let ageMs = Number(feed.dataset.liveAge || NaN);
let agedAt = now();
let confirmedAt = agedAt;

function morph(from, to) {
  if (from.isEqualNode(to)) return;
  if (from.nodeName !== to.nodeName) {
    from.replaceWith(to);
    return;
  }
  if (from.nodeType !== Node.ELEMENT_NODE) {
    from.nodeValue = to.nodeValue;
    return;
  }
  for (const { name } of [...from.attributes])
    if (!to.hasAttribute(name)) from.removeAttribute(name);
  for (const { name, value } of [...to.attributes])
    if (from.getAttribute(name) !== value) from.setAttribute(name, value);
  const old = [...from.childNodes];
  const next = [...to.childNodes];
  next.forEach((node, index) => {
    if (old[index]) morph(old[index], node);
    else from.append(node);
  });
  for (const node of old.slice(next.length)) node.remove();
}

function setAge(value) {
  ageMs = Number(value ?? NaN);
  agedAt = now();
}

function showAge() {
  if (Number.isNaN(ageMs)) return;
  const text = ageLabel(ageMs + now() - agedAt);
  for (const node of all("[data-live-age-text]"))
    if (node.textContent !== text) node.textContent = text;
}

async function refresh(rev) {
  wanted = rev;
  if (fetching) return;
  fetching = true;
  try {
    while (wanted !== shownRev) {
      const wait = askedAt + REFRESH_GAP_MS - now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      askedAt = now();
      const target = wanted;
      const response = await fetch(location.href, {
        cache: "no-store",
        headers: { accept: "text/html", "x-two-island": LIVE_ISLAND },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!response.ok || response.redirected) throw new Error();
      const page = new DOMParser().parseFromString(await response.text(), "text/html");
      // A newer notice makes this response unsafe to apply.
      if (target !== wanted) continue;
      const latest = page.querySelector("[data-live-rev]");
      for (const part of all("[data-live]")) {
        const next = page.querySelector(`[data-live="${part.dataset.live}"]`);
        if (!part.isConnected) continue;
        if (next) morph(part, document.importNode(next, true));
        // For example the voice rooms of an event that has ended.
        else if (latest) part.replaceChildren();
      }
      // Without it live data has been switched off, and the counts stay as they are.
      if (latest) {
        const row = JSON.parse(latest.dataset.liveGoing ?? "null");
        for (const { dataset } of all('[data-island="going-count"]'))
          document.dispatchEvent(
            new CustomEvent("going-count-updated", { detail: { eventKey: dataset.eventKey, row } }),
          );
        confirmedAt = now();
      } else clearNames();
      shownRev = target;
      setAge(latest?.dataset.liveAge);
      showAge();
    }
  } catch {
    // The next frame or reconnect asks again. Until then nobody knows who still wants to be named.
    shownRev = null;
    clearNames();
  } finally {
    fetching = false;
  }
}

function everySecond() {
  showAge();
  const stale = now() - confirmedAt;
  if (stale >= NAMES_MS + FETCH_TIMEOUT_MS) clearNames();
  if (fetching || !all(NAMES).length || stale < NAMES_MS) return;
  shownRev = null;
  void refresh(wanted);
}

function lost(from) {
  if (socket !== from) return;
  socket = undefined;
  clearTimeout(silence);
  from.close();
  failures += 1;
  if (failures >= POLL_AFTER_FAILURES) {
    shownRev = null;
    void refresh(undefined);
  }
  const wait = Math.min(FIRST_RETRY_MS * 2 ** (failures - 1), LAST_RETRY_MS);
  // Spread the visitors out, so a site deploy does not bring them all back at once.
  retry = setTimeout(connect, wait * (0.5 + Math.random() / 2));
}

function connect() {
  if (socket) return;
  clearTimeout(retry);
  const url = new URL(SOCKET_PATH, location.href);
  url.protocol = url.protocol.replace("http", "ws");
  const opened = new WebSocket(url);
  const expectFrame = () => {
    clearTimeout(silence);
    silence = setTimeout(lost, SILENCE_MS, opened);
  };
  socket = opened;
  expectFrame();
  opened.addEventListener("message", ({ data }) => {
    if (socket !== opened) return;
    failures = 0;
    expectFrame();
    const frame = JSON.parse(data);
    // A waiting change must not make the numbers on the page look new.
    if (frame.rev === shownRev) setAge(frame.ageMs);
    void refresh(frame.rev);
  });
  opened.addEventListener("close", () => lost(opened));
}

// These pages run no Svelte, so nothing else hides a picture Discord no longer has.
const AVATARS = ".directory-avatar img";
document.addEventListener(
  "error",
  ({ target }) => {
    if (target instanceof Element && target.matches(AVATARS)) target.remove();
  },
  true,
);
for (const image of all(AVATARS)) if (image.complete && !image.naturalWidth) image.remove();

connect();
setInterval(everySecond, 1_000);
window.addEventListener("online", connect);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) connect();
});
// A page kept for the back button must not hold a socket.
window.addEventListener("pagehide", () => {
  const closing = socket;
  socket = undefined;
  clearTimeout(retry);
  clearTimeout(silence);
  closing?.close();
});
window.addEventListener("pageshow", (event) => {
  if (event.persisted) connect();
});
