// Swaps the server-rendered <main> of /deals between filters. Loaded only on URLs
// that carry price or price_max; every history entry it creates carries one too, so
// a reloaded or restored entry always has this script to handle Back.
(function () {
  "use strict";
  var main = document.getElementById("main");
  if (!main) return;
  var DEADLINE_MS = 10000;
  var HEAD =
    'title,meta[name="description"],meta[name^="twitter:"],meta[property^="og:"],link[rel="canonical"],link[type="text/markdown"]';
  var DATA = 'script[type="application/ld+json"]';
  var pages = new Map();
  var pending = null;
  var opening = false;
  var place = null;
  var shown = address();
  var status = document.createElement("p");
  status.className = "sr-only";
  status.setAttribute("role", "status");
  document.body.append(status);
  var notice = document.createElement("p");
  notice.className = "notice";

  function address() {
    return location.pathname + location.search;
  }

  function mark(y) {
    history.replaceState(y, "");
  }

  // The server says how many seconds its offers stay valid (data-fresh). Age is counted
  // from when the page was asked for, on two clocks: the device can set the wall clock
  // back, and the page clock can stop during sleep. A view that fails either is dropped.
  function keep(path, page, wall, run) {
    if (pages.size > 20) pages.clear();
    var tag = page.querySelector("script[data-fresh]");
    var ms = tag ? tag.getAttribute("data-fresh") * 1000 : 0;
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
    var url = new URL(href, location.href);
    var params = url.searchParams;
    if (url.origin !== location.origin || url.pathname !== "/deals" || url.hash) return null;
    if (params.has("out") || params.has("view")) return null;
    if (!params.has("price") && !params.has("price_max")) params.set("price", "");
    return url.pathname + url.search;
  }

  function settle() {
    if (pending) pending.abort();
    pending = null;
    removeEventListener("beforeunload", leave);
    status.textContent = "";
    notice.remove();
    main.removeAttribute("aria-busy");
    main.style.cssText = "";
  }

  function show(page, control) {
    var next = page.getElementById("main");
    var hadFocus = main.contains(document.activeElement);
    document.head.querySelectorAll(HEAD).forEach((node) => node.remove());
    page.head.querySelectorAll(HEAD).forEach((node) => {
      document.head.append(document.importNode(node, true));
    });
    document.querySelectorAll(DATA).forEach((node) => node.remove());
    page.querySelectorAll(DATA).forEach((node) => {
      document.body.prepend(document.importNode(node, true));
    });
    main.replaceChildren(...document.importNode(next, true).childNodes);
    if (control || hadFocus) {
      var heading = main.querySelector("h1");
      var same =
        control &&
        !control.closest("nav") &&
        Array.from(main.querySelectorAll("search a, search button")).find(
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
    if (!page.querySelector("script[data-fresh]")) return;
    keep(path, page, wall, run);
    return page;
  }

  // A hidden page may have slept with both clocks stopped, so nothing read before it was
  // hidden is shown or reused after. A tab, frozen or restored page all return this way.
  function returned() {
    if (document.hidden) return;
    pages.clear();
    if (pending) pending.again();
    else if (address() !== shown) void go(address());
  }

  // The visitor is going elsewhere, so a filter's late answer must not add a history entry.
  // Back has already moved the address: its answer may be shown, but must not load a page.
  function leave() {
    opening = true;
    if (!pending || pending.control) settle();
  }

  function offerRetry(path) {
    var link = document.createElement("a");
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
    if (opening) stop();
    opening = false;
    place = null;
    void go(path, control);
  }

  // control is the link or button that was used; Back and Forward pass none.
  async function go(path, control) {
    settle();
    var page = kept(path);
    if (!page) {
      var request = new AbortController();
      request.control = control;
      request.again = () => void go(path, control);
      pending = request;
      // Not every phone browser sends this. It is heard only while loading, because a page
      // that always listens may not be kept for Back.
      addEventListener("beforeunload", leave);
      main.setAttribute("aria-busy", "true");
      main.style.opacity = "0.6";
      status.textContent = "Loading deals";
      var timer = setTimeout(() => request.abort(), DEADLINE_MS);
      var lost = false;
      try {
        page = await read(path, request.signal);
      } catch {
        lost = !request.signal.aborted;
      }
      clearTimeout(timer);
      if (pending !== request || document.hidden) return;
      settle();
      if (!page) {
        // Firefox and Safari cancel a read when the visitor leaves, which looks the same as
        // a lost connection. Loading a page then would bring them back here.
        if (lost || opening) offerRetry(path);
        // Any other answer, or none in time, becomes the page load it would have been.
        else if (control) location.assign(path);
        else location.reload();
        return;
      }
    }
    if (control) {
      if (path !== address()) history.pushState(null, "", path);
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
  function findPlace() {
    var request = pending;
    var saved = history.state;
    if (typeof saved !== "number") saved = null;
    if (!request && saved === null) return;
    var from = scrollY;
    if (request) {
      place = saved;
      if (place === null) {
        main.style.minHeight = "9999999px";
        // Without this, Firefox scrolls within the old height.
        main.getBoundingClientRect();
      }
    }
    requestAnimationFrame(() => {
      if (pending !== request) return;
      if (!request) {
        if (history.state === saved) {
          scrollTo(0, saved);
          mark(null);
        }
      } else {
        if (place === null && scrollY !== from) {
          place = scrollY;
          mark(place);
        }
        scrollTo(0, from);
        main.style.minHeight = "";
      }
    });
  }

  keep(shown, document.cloneNode(true), performance.timeOrigin, 0);
  findPlace();

  document.addEventListener("click", (event) => {
    var link = event.target.closest("a[href]");
    if (event.defaultPrevented || event.button || !link) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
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
  document.addEventListener("visibilitychange", returned);
  addEventListener("popstate", () => {
    // The skip link also fires popstate, with nothing to restore.
    if (address() === shown) settle();
    else choose(address());
    findPlace();
  });
})();
