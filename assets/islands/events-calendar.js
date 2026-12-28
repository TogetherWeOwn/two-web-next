(function () {
  "use strict";
  var root = document.querySelector('[data-island="events-calendar"]');
  if (!root) return;
  var discordRead = Math.max(+root.dataset.discordRead || 0, 0);

  var ZONE_SELECTOR = "[data-cal-zone]";
  var CONTENT_SELECTOR = '[data-cal-zone="content"]';
  var HEADING_SELECTOR = "#events-heading";
  var zones = Array.from(root.querySelectorAll(ZONE_SELECTOR));
  var skeleton = root.querySelector('[data-testid="events-loading"]');
  var feedback = root.querySelector("[data-cal-feedback]");
  var input = root.querySelector('[data-testid="events-search"]');
  var form = input && input.closest("form");
  var gameField = root.querySelector('select[name="game"]');
  var gameRevision = 0;
  var LIVE_TESTIDS = [
    "events-view-status",
    "events-search-status",
    "events-past-status",
    "calendar-month-status",
  ];
  var live = LIVE_TESTIDS.map(function (t) {
    return root.querySelector('[data-testid="' + t + '"]');
  });
  var retry = root.querySelector('[data-testid="events-read-retry"]');
  var clearRead = root.querySelector('[data-testid="events-read-clear"]');
  var readStatus = root.querySelector('[data-testid="events-read-status"]');
  var hasRecovery = !!(retry && clearRead && readStatus);
  if (
    zones.length === 0 ||
    !skeleton ||
    !feedback ||
    !input ||
    !form ||
    live.some(function (n) {
      return !n;
    })
  )
    return;

  function syncGridTabStop() {
    var scroll = root.querySelector('[data-testid="events-calendar-scroll"]');
    if (!scroll) return;
    if (scroll.scrollWidth > scroll.clientWidth) scroll.setAttribute("tabindex", "0");
    else scroll.removeAttribute("tabindex");
  }
  window.addEventListener("resize", syncGridTabStop);
  syncGridTabStop();

  var DEBOUNCE_MS = 300;
  var searchMaxLength = Number(root.dataset.searchMaxLength);
  var searchTooLong = root.dataset.searchTooLong;
  var READ_DEADLINE_MS = 10000;

  var HTML_MAX_BYTES = 1048576;

  async function readHtml(response, signal) {
    var reader = response.body && response.body.getReader && response.body.getReader();
    var html = "";
    if (!reader || typeof TextDecoder === "undefined") {
      html = await response.text();
      // UTF-8 byte length: each %XX escape is one byte, every other char is ASCII.
      if (encodeURIComponent(html).replace(/%../g, "x").length > HTML_MAX_BYTES)
        throw new Error("HTML too large");
      return html;
    }
    var decoder = new TextDecoder();
    var total = 0;
    for (var step; !(step = await reader.read()).done; ) {
      total += step.value.byteLength;
      if (total > HTML_MAX_BYTES || signal.aborted) {
        reader.cancel().catch(function () {});
        throw signal.aborted
          ? new DOMException("Aborted", "AbortError")
          : new Error("HTML too large");
      }
      html += decoder.decode(step.value, { stream: true });
    }
    return html + decoder.decode();
  }
  var active = null;
  var activeIsSearch = false;
  var debounceTimer = null;
  var inputRevision = 0;
  var RETRY_AFTER_CAP_MS = 60000;
  var failedIntent = null;
  var cooldownTimer = null;
  var canTimeout = typeof setTimeout !== "undefined" && typeof clearTimeout !== "undefined";
  // Back changes the address before its fetch commits. Replacing that request
  // must not lose the obligation to reconcile the address with the rendered page.
  var renderedAddress = pageAddress(new URL(window.location.href));
  var renderedGame = gameField ? gameField.value : "";

  function pageAddress(url) {
    return url.pathname + url.search;
  }

  function invalidPage() {
    throw new Error("Invalid calendar page");
  }

  var MONTH_NAMES = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
  ];

  function monthLabel(month) {
    var match = /^(\d{1,4})-(\d{1,2})$/.exec(month || "");
    if (!match) return null;
    var year = Number(match[1]);
    var index = Number(match[2]);
    if (year < 1 || index < 1 || index > 12) return null;
    return MONTH_NAMES[index - 1] + " " + year;
  }

  function effectiveGame(raw) {
    var want = (raw || "").trim().toLowerCase();
    var option =
      gameField &&
      gameField.options &&
      Array.from(gameField.options).find(function (item) {
        return item.value.trim().toLowerCase() === want;
      });
    return option ? option.value : "";
  }

  function describeDestination(address, game) {
    var params = new URL(address, window.location.origin).searchParams;
    var q = params.get("q") || "";
    var view = params.get("view") || "list";
    var place =
      view === "calendar"
        ? monthLabel(params.get("month") || "") || "the calendar"
        : "the events list";
    var base =
      q === ""
        ? place
        : view === "calendar"
          ? "results for “" + q + "” in " + place
          : "results for “" + q + "”";
    if (gameField) base += game ? " for “" + game + "”" : " across all games";
    if (params.get("past") === "1") base += " with past events";
    var page = params.get("page");
    if (view !== "calendar" && page !== null && /^\d+$/.test(page) && Number(page) > 1) {
      base = "page " + Number(page) + " of " + base;
    }
    return base;
  }

  function parseRetryAfterMs(value) {
    if (typeof value !== "string") return null;
    if (!/^\d+(\.\d+)?$/.test(value.trim())) return null;
    var seconds = Math.ceil(Number(value.trim()));
    if (!isFinite(seconds) || seconds <= 0) return null;
    return Math.min(seconds * 1000, RETRY_AFTER_CAP_MS);
  }

  function hideRecovery() {
    failedIntent = null;
    if (cooldownTimer !== null) {
      clearTimeout(cooldownTimer);
      cooldownTimer = null;
    }
    if (!hasRecovery) return;
    retry.hidden = true;
    clearRead.hidden = true;
    retry.disabled = false;
    readStatus.textContent = "";
  }

  function startCooldown(ms) {
    if (!canTimeout) return;
    retry.disabled = true;
    if (cooldownTimer !== null) clearTimeout(cooldownTimer);
    cooldownTimer = setTimeout(function () {
      cooldownTimer = null;
      retry.disabled = false;
    }, ms);
  }

  function showRecovery(url, cooldownMs, queryRevision, facetRevision) {
    if (!hasRecovery || inputRevision !== queryRevision || gameRevision !== facetRevision) return;
    // Retain the full URL, including a grid day-jump's card hash. Nothing
    // mutates this intent; fetch still sends only its path and query.
    failedIntent = url;
    var copy =
      "Couldn't load " +
      describeDestination(pageAddress(url), effectiveGame(url.searchParams.get("game"))) +
      ". Showing " +
      describeDestination(renderedAddress, renderedGame) +
      ".";
    if (cooldownMs) {
      var seconds = Math.round(cooldownMs / 1000);
      copy += " Retry available in " + seconds + " second" + (seconds === 1 ? "." : "s.");
    }
    readStatus.textContent = copy;
    retry.hidden = false;
    clearRead.hidden = false;
    retry.disabled = false;
    if (cooldownMs) startCooldown(cooldownMs);
  }

  function cancelDebounce() {
    if (debounceTimer !== null) clearTimeout(debounceTimer);
    debounceTimer = null;
  }

  function calendarHref(href) {
    var url;
    try {
      url = new URL(href, window.location.href);
    } catch (e) {
      return null;
    }
    return url.origin === window.location.origin && url.pathname === "/events" ? url : null;
  }

  function setLoading(on) {
    skeleton.hidden = !on;
    var content = root.querySelector(CONTENT_SELECTOR);
    if (content) content.hidden = on;
    if (on) root.setAttribute("aria-busy", "true");
    else {
      root.removeAttribute("aria-busy");
      syncGridTabStop();
    }
  }

  function replacementControl(control) {
    if (root.contains(control) && !control.closest("[hidden]")) return control;
    var attr = control.hasAttribute("data-testid") ? "data-testid" : "aria-label";
    var identity = control.getAttribute(attr);
    if (!identity) return null;
    return (
      Array.from(root.querySelectorAll("a")).find(function (link) {
        return (
          link.getAttribute(attr) === identity &&
          calendarHref(link.href) &&
          !link.closest("[hidden]")
        );
      }) || null
    );
  }

  function restoreFocus(opts) {
    var target = opts.focus && root.querySelector(opts.focus);
    if (!target && opts.control)
      target = replacementControl(opts.control) || root.querySelector(HEADING_SELECTOR);
    if (target) target.focus();
  }

  async function load(url, push, opts) {
    var showSkeleton = !opts.search;
    hideRecovery();
    var inputAtStart = input.value;
    var inputRevisionAtStart = inputRevision;
    var gameAtStart = gameField && gameField.value;
    var gameRevisionAtStart = gameRevision;
    var focusAtStart = document.activeElement;
    if (active) active.abort();
    var controller = new AbortController();
    controller.fromHistory = !push;
    active = controller;
    var focusMoved = false;
    var trackFocus =
      focusAtStart && (opts.focus || opts.control)
        ? function (event) {
            if (event.target !== focusAtStart) focusMoved = true;
          }
        : null;
    if (trackFocus) document.addEventListener("focusin", trackFocus, { signal: controller.signal });
    function ownsFocus() {
      var current = document.activeElement;
      return (
        !focusMoved &&
        inputRevision === inputRevisionAtStart &&
        (current === focusAtStart ||
          (current === document.body &&
            showSkeleton &&
            focusAtStart &&
            root.contains(focusAtStart) &&
            focusAtStart.closest(CONTENT_SELECTOR)))
      );
    }
    activeIsSearch = !!opts.search;
    setLoading(showSkeleton);
    var response;
    var deadlineTimer = null;
    var retryAfterMs = null;
    function failRead(cooldownMs) {
      var id = response?.headers?.get?.("x-request-id");
      feedback.textContent = root.dataset.loadError + (id ? " Reference: " + id : "");
      setLoading(false);
      if (!push || renderedAddress !== pageAddress(new URL(window.location.href))) {
        window.location.assign(window.location.href);
      } else {
        showRecovery(url, cooldownMs, inputRevisionAtStart, gameRevisionAtStart);
        if (opts.control && focusAtStart && ownsFocus()) restoreFocus(opts);
      }
    }
    if (canTimeout) {
      deadlineTimer = setTimeout(function () {
        if (active !== controller) return;
        deadlineTimer = null;
        active = null;
        activeIsSearch = false;
        try {
          controller.abort();
        } catch (e) {}
        if (trackFocus) document.removeEventListener("focusin", trackFocus);
        failRead(null);
      }, READ_DEADLINE_MS);
    }
    try {
      response = await fetch(url.pathname + url.search, {
        method: "GET",
        headers: { accept: "text/html", "x-two-island": "events-calendar" },
        signal: controller.signal,
      });
      if (!response.ok) {
        if (response.status === 429) {
          retryAfterMs = parseRetryAfterMs(response.headers?.get?.("retry-after"));
        }
        throw new Error("Calendar unavailable");
      }
      var html = await readHtml(response, controller.signal);
      if (active !== controller) return;
      var page = new DOMParser().parseFromString(html, "text/html");
      var next = page.querySelector('[data-island="events-calendar"]');
      var sources = next && Array.from(next.querySelectorAll(ZONE_SELECTOR));
      var canonical = page.querySelector('link[rel="canonical"]');
      if (
        !sources ||
        sources.length !== zones.length ||
        !canonical ||
        sources.some(function (s) {
          return s.getAttribute("data-cal-zone") === null;
        })
      ) {
        invalidPage();
      }
      if (!calendarHref(canonical.href)) invalidPage();
      function authHref(source, endpoint) {
        var href = source.getAttribute("href");
        var returns = new URL(href, window.location.href).searchParams.getAll("next");
        if (
          !href ||
          !href.startsWith(endpoint + "?") ||
          returns.length !== 1 ||
          returns[0] !== pageAddress(url)
        )
          invalidPage();
        return href;
      }
      var authSwaps = [
        ['header a[data-testid="signin"]', "/auth/discord"],
        [".schedule-heading a", "/join"],
      ].map(function (entry) {
        var target = document.querySelector(entry[0]);
        var source = page.querySelector(entry[0]);
        if (!!target !== !!source) invalidPage();
        return { target: target, href: source && authHref(source, entry[1]) };
      });
      Array.from(next.querySelectorAll('a[data-testid="signin"]')).forEach(function (source) {
        authHref(source, "/auth/discord");
      });
      var restoreAfterSwap = (opts.focus || opts.control) && ownsFocus();
      var byName = new Map();
      sources.forEach(function (source) {
        var name = source.getAttribute("data-cal-zone");
        if (byName.has(name)) invalidPage();
        byName.set(name, source);
      });
      var swaps = zones.map(function (target) {
        var name = target.getAttribute("data-cal-zone");
        var source = byName.get(name);
        if (!source) invalidPage();
        byName.delete(name);
        return { target: target, source: source };
      });
      swaps.forEach(function (swap) {
        swap.children = Array.from(swap.source.childNodes).map(function (node) {
          return document.importNode(node, true);
        });
      });
      swaps.forEach(function (swap) {
        swap.target.replaceChildren.apply(swap.target, swap.children);
        swap.target.hidden = swap.source.hidden;
      });
      authSwaps.forEach(function (swap) {
        if (swap.target) swap.target.setAttribute("href", swap.href);
      });
      wireJumpForm();
      var read = +next.dataset.discordRead;
      var newerRead = read > Math.abs(discordRead);
      var discordRecovered = newerRead && discordRead % 2 === 1 && read % 2 === 0;
      if (newerRead) discordRead = read;
      else if (!(read >= 0) && discordRead > 0) discordRead = -discordRead;
      root.dataset.view = next.dataset.view;
      root.dataset.month = next.dataset.month;
      root.dataset.past = next.dataset.past;
      live.forEach(function (node, i) {
        var source = page.querySelector('[data-testid="' + LIVE_TESTIDS[i] + '"]');
        if (source)
          node.textContent =
            source.textContent +
            (i === 1 && discordRecovered ? " Discord events are available again." : "");
      });
      var sourceGame = page.querySelector('select[name="game"]');
      renderedGame = sourceGame ? sourceGame.value : "";
      if (
        opts.syncInput &&
        input.value === inputAtStart &&
        inputRevision === inputRevisionAtStart
      ) {
        var sourceInput = page.querySelector('[data-testid="events-search"]');
        if (sourceInput) input.value = sourceInput.getAttribute("value") || "";
      }
      if (
        opts.syncInput &&
        gameField &&
        gameField.value === gameAtStart &&
        gameRevision === gameRevisionAtStart
      ) {
        if (sourceGame) gameField.value = renderedGame;
      }
      var canonicalLink = document.querySelector('link[rel="canonical"]');
      var ogUrl = document.querySelector('meta[property="og:url"]');
      if (canonicalLink) canonicalLink.href = canonical.href;
      if (ogUrl) ogUrl.content = canonical.href;
      if (push) window.history.pushState(null, "", url.pathname + url.search + url.hash);
      renderedAddress = pageAddress(url);
      feedback.textContent = overLimit() ? searchTooLong : "";
      setLoading(false);
      if (restoreAfterSwap) restoreFocus(opts);
    } catch (error) {
      if (active !== controller || error.name === "AbortError") return;
      if (
        showSkeleton &&
        inputRevision === inputRevisionAtStart &&
        gameRevision === gameRevisionAtStart &&
        error &&
        error.message === "HTML too large"
      ) {
        feedback.textContent = root.dataset.loadError;
        setLoading(false);
        window.location.assign(url.pathname + url.search + url.hash);
        return;
      }
      failRead(retryAfterMs);
    } finally {
      if (trackFocus) document.removeEventListener("focusin", trackFocus);
      if (deadlineTimer !== null) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
      }
      if (active === controller) {
        setLoading(false);
        active = null;
        activeIsSearch = false;
      }
    }
  }

  function searchUrl(value) {
    var url = new URL("/events", window.location.origin);
    if (value.trim() !== "") url.searchParams.set("q", value);
    var current = new URL(window.location.href).searchParams;
    if (current.get("past") === "1") {
      url.searchParams.set("past", "1");
    }
    var game = gameField ? gameField.value : current.get("game");
    if (game !== null && game !== undefined && String(game).trim() !== "") {
      url.searchParams.set("game", String(game).trim());
    }
    return url;
  }

  function overLimit() {
    return Array.from(input.value).length > searchMaxLength;
  }

  function runSearch() {
    if (overLimit()) {
      feedback.textContent = searchTooLong;
      if (!active) restoreAddress();
      return;
    }
    load(searchUrl(input.value), true, { search: true });
  }

  root.addEventListener("click", function (event) {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    )
      return;
    var link = event.target.closest("a");
    if (
      !link ||
      !root.contains(link) ||
      link.hasAttribute("download") ||
      (link.target && link.target !== "_self")
    )
      return;
    cancelDebounce();
    var control = event.detail === 0 && document.activeElement === link ? link : null;

    if (link.hasAttribute("data-cal-jump")) {
      var hash = link.hash;
      var url = calendarHref(link.href);
      if (!url) return;
      event.preventDefault();
      load(url, true, { syncInput: true, focus: hash || null, control: control });
      return;
    }

    var target = calendarHref(link.href);
    if (!target) return;
    event.preventDefault();
    load(target, true, { syncInput: true, control: control });
  });

  // IME composition: partial text is not a query. While composing, typing still
  // supersedes an active search but schedules nothing; compositionend schedules
  // the single search from the committed value (a trailing input event only
  // reschedules that same timer, so it cannot double-submit).
  var composing = false;

  function cancelSearch() {
    if (activeIsSearch) {
      active.abort();
      active = null;
      activeIsSearch = false;
      return true;
    }
  }

  function scheduleSearch() {
    inputRevision += 1;
    cancelDebounce();
    hideRecovery();
    cancelSearch();
    if (composing) return;
    debounceTimer = setTimeout(function () {
      debounceTimer = null;
      runSearch();
    }, DEBOUNCE_MS);
  }

  input.addEventListener("compositionstart", function () {
    composing = true;
    scheduleSearch();
  });

  input.addEventListener("compositionend", function () {
    composing = false;
    scheduleSearch();
  });

  input.addEventListener("input", function (event) {
    if (event && event.isComposing) composing = true;
    scheduleSearch();
  });

  if (gameField)
    gameField.addEventListener("change", async function () {
      gameRevision += 1;
      hideRecovery();
      if (cancelSearch()) {
        // Let an immediate form submission replace the cancelled search first.
        await Promise.resolve();
        if (!active) restoreAddress();
      }
    });

  form.addEventListener("submit", function (event) {
    event.preventDefault();
    cancelDebounce();
    if (composing || (event && event.isComposing)) return;
    runSearch();
  });

  if (hasRecovery) {
    function parkFocus(control) {
      if (document.activeElement !== control) return;
      var target = root.querySelector(HEADING_SELECTOR) || input;
      if (target) target.focus();
    }
    retry.addEventListener("click", function () {
      if (!failedIntent || retry.disabled) return;
      parkFocus(retry);
      var intent = failedIntent;
      load(intent, true, {
        syncInput: true,
        focus: intent.hash || null,
      });
    });
    clearRead.addEventListener("click", function () {
      if (!failedIntent) return;
      input.value = new URL(renderedAddress, window.location.origin).searchParams.get("q") || "";
      if (gameField) gameField.value = renderedGame;
      feedback.textContent = overLimit() ? searchTooLong : "";
      parkFocus(clearRead);
      hideRecovery();
    });
  }

  var JUMP_FORM_SELECTOR = '[data-testid="calendar-month-jump"]';
  var JUMP_SUBMIT_SELECTOR = '[data-testid="calendar-month-jump-submit"]';
  var wiredJumpForm = null;

  function jumpUrl(formEl) {
    var url = new URL("/events", window.location.origin);
    url.searchParams.set("view", "calendar");
    ["month", "game", "past"].forEach(function (name) {
      var field = formEl.querySelector('[name="' + name + '"]');
      if (field && field.value) url.searchParams.set(name, field.value);
    });
    return url;
  }

  function wireJumpForm() {
    var formEl = root.querySelector(JUMP_FORM_SELECTOR);
    if (!formEl || formEl === wiredJumpForm) return;
    wiredJumpForm = formEl;
    formEl.addEventListener("submit", function (event) {
      event.preventDefault();
      cancelDebounce();
      var submitter = (event && event.submitter) || formEl.querySelector(JUMP_SUBMIT_SELECTOR);
      var control = submitter && formEl.contains(document.activeElement) ? submitter : null;
      load(jumpUrl(formEl), true, {
        syncInput: true,
        control: control,
        focus: JUMP_SUBMIT_SELECTOR,
      });
    });
  }

  function restoreAddress(syncInput) {
    var url = calendarHref(window.location.href);
    // A fragment-only navigation (the skip link to #main) also fires popstate.
    // It leaves path and query on the rendered page, so there is nothing to
    // restore: no request, no skeleton, no touch to the box or its debounce.
    // An in-flight Back/forward read still owns the zones and must be replaced.
    if (url && pageAddress(url) === renderedAddress && !active?.fromHistory) return;
    cancelDebounce();
    if (url) load(url, false, { syncInput });
  }
  window.addEventListener("popstate", () => restoreAddress(true));

  wireJumpForm();
})();
