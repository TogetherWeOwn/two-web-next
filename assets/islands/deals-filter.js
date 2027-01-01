// Swaps the server-rendered <main> of /deals between filters. Loaded only on URLs
// that carry price or price_max; every history entry it creates carries one too, so
// a reloaded or restored entry always has this script to handle Back.
"use strict";
(function () {
  var doc = document;
  var loc = location;
  var hist = history;
  var main = doc.getElementById("main");
  if (!main) return;
  var style = main.style;
  var DEADLINE_MS = 10000;
  var HEAD =
    'title,meta[name="description"],meta[name^="twitter:"],meta[property^="og:"],link[rel="canonical"],link[type="text/markdown"]';
  var FRESH = "script[data-fresh]";
  var DATA = 'script[type="application/ld+json"]';
  var pages = new Map();
  var pending = null;
  var opening = false;
  var place = null;
  var shown = address();
  var status = doc.createElement("p");
  status.className = "sr-only";
  status.setAttribute("role", "status");
  doc.body.append(status);
  var notice = doc.createElement("p");
  notice.className = "notice";

  var frame = (callback) => requestAnimationFrame(callback);

  var BEFORE_UNLOAD = "beforeunload";
  var COMPLETE = "complete";

  function address() {
    return loc.pathname + loc.search;
  }

  function mark(y) {
    hist.replaceState(y, "");
  }

  function hold() {
    if (place === null) {
      place = scrollY;
      mark(place);
    }
  }

  // The server says how many seconds its offers stay valid (data-fresh). Age is counted
  // from when the page was asked for, on two clocks: the device can set the wall clock
  // back, and the page clock can stop during sleep. A view that fails either is dropped.
  function keep(path, page, wall, run) {
    if (pages.size > 20) pages.clear();
    var ms = page.querySelector(FRESH)?.getAttribute("data-fresh") * 1000;
    pages.set(path, { page: page, wall: wall, run: run, ms: ms });
  }

  function kept(path) {
    pages.forEach((entry, key) => {
      var ages = [Date.now() - entry.wall, performance.now() - entry.run];
      if (!ages.every((age) => age >= 0 && age < entry.ms)) pages.delete(key);
    });
    return pages.get(path)?.page;
  }

  function filterPath(href) {
    var url = new URL(href, loc.href);
    var params = url.searchParams;
    if (
      url.origin !== loc.origin ||
      url.pathname !== "/deals" ||
      url.hash ||
      params.has("out") ||
      params.has("view")
    )
      return null;
    if (!params.has("price") && !params.has("price_max")) params.set("price", "");
    return url.pathname + url.search;
  }

  function settle() {
    pending?.abort();
    pending = null;
    removeEventListener(BEFORE_UNLOAD, leave);
    status.textContent = "";
    notice.remove();
    main.removeAttribute("aria-busy");
    style.cssText = "";
  }

  function show(page, control) {
    var next = page.getElementById("main");
    var hadFocus = main.contains(doc.activeElement);
    doc.head.querySelectorAll(HEAD).forEach((node) => node.remove());
    page.head.querySelectorAll(HEAD).forEach((node) => {
      doc.head.append(doc.importNode(node, true));
    });
    doc.querySelectorAll(DATA).forEach((node) => node.remove());
    page.querySelectorAll(DATA).forEach((node) => {
      doc.body.prepend(doc.importNode(node, true));
    });
    main.replaceChildren(...doc.importNode(next, true).childNodes);
    if (control || hadFocus) {
      var heading = main.querySelector("h1");
      var same =
        control &&
        !control.closest("nav") &&
        [...main.querySelectorAll("search a, search button")].find(
          (node) => node.getAttribute("href") === control.getAttribute("href"),
        );
      heading.tabIndex = -1;
      (same || heading).focus({ preventScroll: true });
    }
    var count = main.querySelectorAll(".deals-grid > li").length;
    status.textContent = count ? count + (count === 1 ? " deal" : " deals") : "No deals";
  }

  // Resolves to nothing when the answer is not a filter page, and rejects when none came.
  async function read(path, signal) {
    var wall = Date.now();
    var run = performance.now();
    var response = await fetch(path, { headers: { accept: "text/html" }, signal: signal });
    if (!response.ok || response.redirected) return;
    var page = new DOMParser().parseFromString(await response.text(), "text/html");
    // Only filter pages carry this script.
    if (!page.querySelector(FRESH)) return;
    keep(path, page, wall, run);
    return page;
  }

  // A hidden page may have slept with both clocks stopped, so nothing read before it was
  // hidden is shown or reused after. A tab, frozen or restored page all return this way.
  function returned() {
    if (doc.hidden) return;
    pages.clear();
    if (pending) {
      // Preserve the browser's restored offset if visibility returned before the capture frame.
      if (style.minHeight) hold();
      pending.again();
    } else if (address() !== shown) {
      void go(address());
    }
  }

  // The visitor is going elsewhere, so a filter's late answer must not add a history entry.
  // Back has already moved the address: its answer may be shown, but must not load a page.
  function leave() {
    opening = true;
    if (!pending || pending.pick) settle();
  }

  function offerRetry(path, picked) {
    var link = doc.createElement("a");
    link.resume = !picked; // This link retries the current history entry.
    // Keep the current offset if no history position was captured before the notice.
    if (!picked) hold();
    link.href = path;
    link.textContent = "Try again";
    notice.textContent = status.textContent = "These deals did not load. ";
    notice.append(link);
    main.prepend(notice);
    notice.scrollIntoView({ block: "nearest" });
  }

  // The visitor asked for a view. As with ordinary links, that wins over a page that is
  // still opening. A return to the tab asks for nothing, so it leaves that page alone.
  function choose(path, control) {
    removeEventListener("load", findPlace);
    if (opening) stop();
    opening = false;
    // Retrying a history read keeps the destination entry and its saved place.
    if (!control?.resume) place = null;
    void go(path, control);
  }

  // An explicit retry still supplies a link for focus after the page is replaced.
  async function go(path, control) {
    var picked = control && !control.resume;
    settle();
    var page = kept(path);
    if (!page) {
      var request = new AbortController();
      request.pick = picked;
      request.again = () => void go(path, control);
      pending = request;
      // Not every phone browser sends this. It is heard only while loading, because a page
      // that always listens may not be kept for Back.
      addEventListener(BEFORE_UNLOAD, leave);
      main.setAttribute("aria-busy", "true");
      style.opacity = "0.6";
      status.textContent = "Loading deals";
      var timer = setTimeout(() => request.abort(), DEADLINE_MS);
      var lost = false;
      try {
        page = await read(path, request.signal);
      } catch {
        lost = !request.signal.aborted;
        // A fast failure can arrive before the history position is captured.
        if (style.minHeight) await new Promise(frame);
      }
      clearTimeout(timer);
      if (pending !== request || doc.hidden) return;
      settle();
      if (!page) {
        // Firefox and Safari cancel a read when the visitor leaves, which looks the same as
        // a lost connection. Loading a page then would bring them back here.
        if (lost || opening) offerRetry(path, picked);
        // Any other answer, or none in time, becomes the page load it would have been.
        else if (picked) loc.assign(path);
        else loc.reload();
        return;
      }
    }
    if (picked) {
      if (path !== address()) hist.pushState(null, "", path);
      else mark(null);
      scrollTo(0, 0);
    }
    shown = path;
    show(page, control);
    if (place !== null) {
      scrollTo(0, place);
      mark(null);
    }
  }

  // The browser puts the scroll back right after popstate, too soon for a view that is still
  // being read. Room is made for one frame, before it is painted, to learn the place, and
  // saved on the history entry so leaving early does not overwrite it with the old view's place.
  // On a fresh load, keep the offset until load fires so late resources cannot overwrite it.
  function findPlace() {
    var request = pending;
    var saved = hist.state;
    if (typeof saved !== "number") saved = null;
    if (!request && saved === null) return;
    var from = scrollY;
    if (request) {
      place = saved;
      if (place === null) {
        style.minHeight = "9999999px";
        // Without this, Firefox scrolls within the old height.
        main.getBoundingClientRect();
      }
    } else if (doc.readyState !== COMPLETE) {
      addEventListener("load", findPlace, { once: true });
    }
    frame(() => {
      if (pending !== request) return;
      if (request) {
        // The destination may be at the same offset as the outgoing view.
        hold();
        scrollTo(0, from);
        style.minHeight = "";
      } else if (hist.state === saved) {
        scrollTo(0, saved);
        if (doc.readyState === COMPLETE) mark(null);
      }
    });
  }

  keep(shown, doc.cloneNode(true), performance.timeOrigin, 0);
  findPlace();

  doc.addEventListener("click", (event) => {
    var link = event.target.closest("a[href]");
    if (
      event.defaultPrevented ||
      event.button ||
      !link ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    )
      return;
    var path = main.contains(link) && filterPath(link.href);
    if (!path) {
      leave();
      return;
    }
    event.preventDefault();
    choose(path, link);
  });
  main.addEventListener("submit", (event) => {
    event.preventDefault();
    var fields = new URLSearchParams(new FormData(event.target));
    choose(filterPath("/deals?" + fields), event.submitter || event.target.querySelector("button"));
  });
  doc.addEventListener("visibilitychange", returned);
  addEventListener("popstate", () => {
    // The skip link also fires popstate, with nothing to restore.
    if (address() === shown) settle();
    else choose(address());
    findPlace();
  });
})();
