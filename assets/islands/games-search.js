// Answers a title search on /games in place. Without this script, or when anything here
// is unexpected, the form loads an ordinary page.
(function () {
  "use strict";
  var main = document.getElementById("main");
  if (!main) return;
  var DEADLINE_MS = 10000;
  var PAUSE_MS = 300;
  var FRESH_MS = 30000;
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

  function read(path) {
    if (ahead && ahead.path === path && Date.now() - ahead.at < FRESH_MS) return ahead;
    drop();
    var request = new AbortController();
    var deadline = setTimeout(() => request.abort(), DEADLINE_MS);
    var answer = fetch(path, { headers: { accept: "text/html" }, signal: request.signal })
      .then((response) => {
        if (!response.ok || response.redirected) throw new Error("Search unavailable");
        return response.text();
      })
      .then((html) => {
        var page = new DOMParser().parseFromString(html, "text/html");
        if (!page.querySelector("#main .title-search") || !styled(page))
          throw new Error("Unexpected page");
        return page;
      })
      .finally(() => clearTimeout(deadline));
    // A read made ahead of a search may fail unseen. The search then asks again.
    answer.catch(() => {
      if (ahead && ahead.request === request) ahead = null;
    });
    ahead = { path: path, request: request, answer: answer, at: Date.now() };
    return ahead;
  }

  function settle() {
    pending = null;
    status.textContent = "";
    main.removeAttribute("aria-busy");
    main.style.opacity = "";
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
      : "No games match your search.";
  }

  async function go(path, back) {
    var wanted = (pending = read(path));
    clearTimeout(timer);
    main.setAttribute("aria-busy", "true");
    main.style.opacity = "0.6";
    status.textContent = "Loading games";
    var page = null;
    try {
      page = await wanted.answer;
    } catch {}
    if (pending !== wanted) return;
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
    if (!form || pending || navigator.connection?.saveData) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      var path = searchPath(form);
      if (path && path !== address()) read(path);
    }, PAUSE_MS);
  });
  // Leaving: a late answer must not replace the page or add a history entry. Back has
  // already moved the address, so its answer must still arrive.
  document.addEventListener("click", (event) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || !event.target.closest("a[href]"))
      return;
    if (address() === shown) settle();
  });
  addEventListener("pagehide", () => {
    settle();
    drop();
  });
  addEventListener("popstate", () => {
    // A link to a part of this page also fires popstate, with nothing to load.
    settle();
    if (address() !== shown) void go(address(), true);
  });
})();
