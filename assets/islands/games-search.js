// Answers a title search on /games in place. Without this script, or when anything here
// is unexpected, the form loads an ordinary page.
(function () {
  "use strict";
  var main = document.getElementById("main");
  if (!main) return;
  var DEADLINE_MS = 10000;
  var PAUSE_MS = 300;
  var FRESH_MS = 30000;
  var LEAVING_MS = 1000;
  var HEAD =
    'title,meta[name="description"],meta[name^="twitter:"],meta[property^="og:"],link[rel="canonical"]';
  var DATA = 'script[type="application/ld+json"]';
  var STYLES = 'link[rel="stylesheet"]';
  var ahead = null;
  var pending = null;
  var timer;
  var shown = address();
  var status = document.createElement("p");
  status.className = "sr-only";
  status.setAttribute("role", "status");
  document.body.append(status);
  var notice = document.createElement("p");
  notice.className = "notice";
  notice.setAttribute("role", "alert");

  function address() {
    return location.pathname + location.search;
  }

  function searchForm(node) {
    return node && node.closest(".title-search form");
  }

  function searchPath(form) {
    var fields = new URLSearchParams(new FormData(form));
    var title = (fields.get("q") || "").trim();
    if (!title) return null;
    fields.set("q", title);
    return "/games?" + fields;
  }

  // A page from a newer release needs stylesheets this one may not have loaded.
  function styled(page) {
    var loaded = Array.from(document.querySelectorAll(STYLES), (link) => link.getAttribute("href"));
    return Array.from(page.querySelectorAll(STYLES)).every((link) =>
      loaded.includes(link.getAttribute("href")),
    );
  }

  function drop() {
    clearTimeout(timer);
    if (ahead) ahead.request.abort();
    ahead = null;
  }

  // Gives the page, or null for an answer the browser should handle itself. Fails when the
  // read was cut off: some browsers do that as soon as the visitor starts to leave.
  function read(path) {
    if (ahead && ahead.path === path && Date.now() - ahead.at < FRESH_MS) return ahead.answer;
    drop();
    var request = new AbortController();
    var late = false;
    var deadline = setTimeout(() => {
      late = true;
      request.abort();
    }, DEADLINE_MS);
    var answer = fetch(path, { headers: { accept: "text/html" }, signal: request.signal })
      .then((response) => (response.ok && !response.redirected ? response.text() : ""))
      .then((html) => {
        var page = new DOMParser().parseFromString(html, "text/html");
        return page.querySelector("#main .title-search") && styled(page) ? page : null;
      })
      .catch((error) => {
        if (late) return null;
        throw error;
      })
      .finally(() => clearTimeout(deadline));
    var next = (ahead = { path: path, request: request, answer: answer, at: Date.now() });
    // A read made ahead of a search may fail unseen. The search then asks again.
    function forget(page) {
      if (!page && ahead === next) ahead = null;
    }
    answer.then(forget, () => forget(null));
    return answer;
  }

  function settle() {
    pending = null;
    status.textContent = "";
    main.removeAttribute("aria-busy");
    main.style.opacity = "";
    notice.remove();
  }

  // The visitor is going elsewhere. A late search must not replace the page or add a history
  // entry. Back has already moved the address, so its answer may still arrive.
  function leave() {
    if (pending && pending.back) pending.left = true;
    else settle();
  }

  function offer(path) {
    settle();
    var again = document.createElement("a");
    again.setAttribute("href", path);
    again.textContent = "Try again";
    notice.replaceChildren("The games did not load. ", again);
    main.prepend(notice);
    scrollTo(0, 0);
  }

  function show(page, back) {
    document.head.querySelectorAll(HEAD).forEach((node) => node.remove());
    page.head.querySelectorAll(HEAD).forEach((node) => {
      document.head.append(document.importNode(node, true));
    });
    document.querySelectorAll(DATA).forEach((node) => node.remove());
    page.querySelectorAll(DATA).forEach((node) => {
      document.body.prepend(document.importNode(node, true));
    });
    main.replaceChildren(...document.importNode(page.getElementById("main"), true).childNodes);
    // The field that had focus is gone. A new page would start from the top too.
    main.style.outline = "none";
    main.focus({ preventScroll: true });
    // Back has already put the page where it was.
    if (!back) scrollTo(0, 0);
    var count = main.querySelectorAll("#results > li").length;
    status.textContent = count
      ? "Showing " + count + (count === 1 ? " game" : " games")
      : main.querySelector(".title-search p")?.textContent || "No games shown.";
  }

  async function go(path, back) {
    settle();
    clearTimeout(timer);
    var mine = (pending = { back: back, left: false });
    main.setAttribute("aria-busy", "true");
    main.style.opacity = "0.6";
    status.textContent = "Loading games";
    var page = null;
    var cut = false;
    try {
      page = await read(path);
    } catch {
      // Loading a page now would replace the one a leaving visitor asked for, and not every
      // browser says that they are leaving. So offer the page instead.
      cut = true;
      await new Promise((resolve) => setTimeout(resolve, LEAVING_MS));
    }
    if (pending !== mine || (!page && mine.left)) return;
    if (cut) return offer(path);
    ahead = null;
    settle();
    if (!page) {
      if (back) location.reload();
      else location.assign(path);
      return;
    }
    if (!back && path !== address()) history.pushState(null, "", path);
    shown = path;
    show(page, back);
  }

  main.addEventListener("submit", (event) => {
    var path = searchForm(event.target) && searchPath(event.target);
    settle();
    if (!path || event.defaultPrevented) return;
    event.preventDefault();
    void go(path, false);
  });
  // The next page is asked for when typing pauses, so it is usually here by the time the
  // search is sent.
  main.addEventListener("input", (event) => {
    var form = searchForm(event.target);
    if (!form || pending?.back) return;
    // A submitted search would replace the field while the visitor is editing it.
    if (pending) {
      settle();
      drop();
    }
    if (navigator.connection?.saveData) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      var path = searchPath(form);
      if (path && path !== address()) void read(path);
    }, PAUSE_MS);
  });
  document.addEventListener("click", (event) => {
    var link = event.target.closest("a[href]");
    if (!link || event.metaKey || event.ctrlKey || event.shiftKey) return;
    // A link to a part of this page leaves nothing.
    if (!link.hash || link.pathname + link.search !== address()) leave();
  });
  addEventListener("beforeunload", leave);
  addEventListener("pagehide", () => {
    settle();
    drop();
  });
  function follow() {
    if (address() !== shown) void go(address(), true);
    else if (pending ? pending.back : notice.isConnected) settle();
  }
  addEventListener("popstate", follow);
  // The browser may bring back a page that was left before its Back had loaded.
  addEventListener("pageshow", follow);
})();
