(function () {
  "use strict";
  function init() {
    var root = document.querySelector("[data-games-search]");
    if (!root || root.getAttribute("data-games-search-init") === "1") return;
    root.setAttribute("data-games-search-init", "1");
    var form = root.querySelector("form");
    var input = root.querySelector("#game-title-search");
    var panel = root.querySelector("#game-title-search-panel");
    var status = root.querySelector("#game-title-search-status");
    if (!form || !input || !panel || !status) return;

    var SEARCH_ENDPOINT = "/games/search.json";
    var REQUEST_TIMEOUT_MS = 5000;
    var DEBOUNCE_MS = 70;
    var CACHE_MAX = 64;
    var MAX_LENGTH = Number(input.getAttribute("maxlength")) || 80;
    var LIST_ID = "game-title-search-list";
    var SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
    var PLATFORM_SHORT = { "PC (Microsoft Windows)": "PC" };

    var usdFormatter =
      typeof Intl !== "undefined" && Intl.NumberFormat
        ? new Intl.NumberFormat("en", {
            style: "currency",
            currency: "USD",
            currencyDisplay: "code",
          })
        : null;

    var cache = new Map();
    var activeController = null;
    var activeQueryLower = "";
    var debounceTimer = null;
    var composing = false;
    var requestSeq = 0;
    var renderedSeq = 0;
    var activeIndex = -1;
    var currentOptions = [];
    var lastRenderedQuery = "";

    input.setAttribute("role", "combobox");
    input.setAttribute("aria-autocomplete", "list");
    input.setAttribute("aria-haspopup", "listbox");
    input.setAttribute("aria-expanded", "false");
    input.setAttribute("aria-controls", LIST_ID);

    function formatUsd(cents) {
      if (typeof cents !== "number" || !Number.isFinite(cents)) return "";
      if (usdFormatter) return usdFormatter.format(cents / 100);
      return "USD " + (cents / 100).toFixed(2);
    }

    function hiddenFilterParams() {
      var params = new URLSearchParams();
      var inputs = form.querySelectorAll('input[type="hidden"][name]');
      for (var i = 0; i < inputs.length; i++) {
        var name = inputs[i].getAttribute("name");
        var val = inputs[i].value;
        if (name && name !== "q" && name !== "sort" && name !== "page" && val) {
          params.append(name, val);
        }
      }
      return params;
    }

    function fullSearchHref(query) {
      var params = hiddenFilterParams();
      params.set("q", query);
      return "/games?" + params.toString();
    }

    function endpointUrl(query) {
      var params = hiddenFilterParams();
      params.set("q", query);
      return SEARCH_ENDPOINT + "?" + params.toString();
    }

    function announce(text) {
      status.textContent = text;
    }

    function clearDebounce() {
      if (debounceTimer !== null) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
    }

    function abortActive() {
      if (activeController) {
        try {
          activeController.abort();
        } catch (_err) {}
        activeController = null;
        activeQueryLower = "";
      }
    }

    function setExpanded(open) {
      input.setAttribute("aria-expanded", open ? "true" : "false");
      panel.hidden = !open;
      if (!open) {
        activeIndex = -1;
        input.removeAttribute("aria-activedescendant");
      }
    }

    function closePanel() {
      currentOptions = [];
      panel.textContent = "";
      setExpanded(false);
    }

    function setActiveIndex(nextIndex) {
      var count = currentOptions.length;
      if (!count) {
        activeIndex = -1;
        input.removeAttribute("aria-activedescendant");
        return;
      }
      if (nextIndex < 0) nextIndex = count - 1;
      if (nextIndex >= count) nextIndex = 0;
      for (var i = 0; i < count; i++) {
        currentOptions[i].setAttribute("aria-selected", i === nextIndex ? "true" : "false");
      }
      activeIndex = nextIndex;
      var activeEl = currentOptions[nextIndex];
      input.setAttribute("aria-activedescendant", activeEl.id);
      if (typeof activeEl.scrollIntoView === "function") {
        activeEl.scrollIntoView({ block: "nearest" });
      }
    }

    function cacheSet(key, entry) {
      if (cache.has(key)) cache.delete(key);
      cache.set(key, entry);
      while (cache.size > CACHE_MAX) {
        var oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        cache.delete(oldest);
      }
    }

    function rankGames(games, queryLower) {
      return games.slice().sort(function (a, b) {
        var an = a.name.toLowerCase();
        var bn = b.name.toLowerCase();
        var ar = an === queryLower ? 0 : an.indexOf(queryLower) === 0 ? 1 : 2;
        var br = bn === queryLower ? 0 : bn.indexOf(queryLower) === 0 ? 1 : 2;
        if (ar !== br) return ar - br;
        var ay = a.releaseYear || "";
        var by = b.releaseYear || "";
        if (ay !== by) return ay < by ? 1 : -1;
        if (an !== bn) return an < bn ? -1 : 1;
        return a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0;
      });
    }

    function lookupCached(queryLower) {
      var exact = cache.get(queryLower);
      if (exact) return exact;
      var entries = Array.from(cache.entries());
      for (var i = entries.length - 1; i >= 0; i--) {
        var key = entries[i][0];
        var entry = entries[i][1];
        if (!entry.hasMore && queryLower.indexOf(key) !== -1) {
          var filtered = [];
          for (var j = 0; j < entry.games.length; j++) {
            if (entry.games[j].name.toLowerCase().indexOf(queryLower) !== -1) {
              filtered.push(entry.games[j]);
            }
          }
          return { games: rankGames(filtered, queryLower), hasMore: false };
        }
      }
      return null;
    }

    function buildMetaLine(game) {
      var parts = [];
      if (game.releaseYear) parts.push(game.releaseYear);
      if (Array.isArray(game.platforms) && game.platforms.length) {
        var labels = [];
        for (var i = 0; i < game.platforms.length && i < 3; i++) {
          var p = game.platforms[i];
          labels.push(PLATFORM_SHORT[p] || p);
        }
        parts.push(labels.join(", "));
      }
      if (Array.isArray(game.genres) && game.genres.length) {
        parts.push(game.genres.slice(0, 2).join(", "));
      }
      return parts.join(" · ");
    }

    function renderResults(query, games, hasMore) {
      panel.textContent = "";
      currentOptions = [];
      activeIndex = -1;
      input.removeAttribute("aria-activedescendant");
      lastRenderedQuery = query.toLowerCase();

      if (!games.length) {
        var empty = document.createElement("p");
        empty.className = "live-search-message";
        empty.setAttribute("data-search-empty", "true");
        var emptyText = document.createElement("span");
        emptyText.textContent = 'No games match "' + query + '".';
        var clearBtn = document.createElement("button");
        clearBtn.type = "button";
        clearBtn.className = "live-search-action";
        clearBtn.setAttribute("data-search-clear", "true");
        clearBtn.textContent = "Clear search";
        clearBtn.addEventListener("click", function () {
          clearDebounce();
          abortActive();
          input.value = "";
          lastRenderedQuery = "";
          closePanel();
          announce("Search cleared.");
          input.focus();
        });
        empty.appendChild(emptyText);
        empty.appendChild(clearBtn);
        panel.appendChild(empty);
        setExpanded(true);
        announce("No games match " + query + ".");
        return;
      }

      var list = document.createElement("ul");
      list.id = LIST_ID;
      list.className = "live-search-list";
      list.setAttribute("role", "listbox");
      list.setAttribute("aria-label", "Matching games");

      for (var i = 0; i < games.length; i++) {
        var game = games[i];
        if (!game || typeof game.slug !== "string" || !SLUG_RE.test(game.slug)) continue;
        var li = document.createElement("li");
        li.setAttribute("role", "presentation");

        var link = document.createElement("a");
        link.id = "game-search-opt-" + i;
        link.className = "live-search-option";
        link.href = "/games/" + encodeURIComponent(game.slug);
        link.setAttribute("role", "option");
        link.setAttribute("aria-selected", "false");
        link.setAttribute("data-search-slug", game.slug);

        var nameEl = document.createElement("span");
        nameEl.className = "live-search-name";
        nameEl.textContent = game.name;
        link.appendChild(nameEl);

        var metaText = buildMetaLine(game);
        if (metaText) {
          var metaEl = document.createElement("span");
          metaEl.className = "live-search-meta";
          metaEl.textContent = metaText;
          link.appendChild(metaEl);
        }

        if (typeof game.priceUsdCents === "number" && Number.isFinite(game.priceUsdCents)) {
          var priceEl = document.createElement("span");
          priceEl.className = "live-search-price";
          var priceText = "From " + formatUsd(game.priceUsdCents);
          if (Array.isArray(game.stores) && game.stores.length) {
            priceText += " · " + game.stores.join(", ");
          }
          priceEl.textContent = priceText;
          link.appendChild(priceEl);
        }

        li.appendChild(link);
        list.appendChild(li);
        currentOptions.push(link);
      }

      panel.appendChild(list);

      if (hasMore) {
        var footer = document.createElement("div");
        footer.className = "live-search-footer";
        var moreLink = document.createElement("a");
        moreLink.href = fullSearchHref(query);
        moreLink.textContent = 'See all results for "' + query + '"';
        footer.appendChild(moreLink);
        panel.appendChild(footer);
      }

      setExpanded(true);
      announce(
        games.length === 1
          ? "1 game found for " + query + "."
          : games.length + (hasMore ? "+" : "") + " games found for " + query + ".",
      );
    }

    function renderError(query, isTimeout) {
      panel.textContent = "";
      currentOptions = [];
      activeIndex = -1;
      input.removeAttribute("aria-activedescendant");

      var wrap = document.createElement("div");
      wrap.className = "live-search-message";
      wrap.setAttribute("role", "alert");
      wrap.setAttribute("data-search-error", isTimeout ? "timeout" : "failed");

      var msg = document.createElement("span");
      msg.textContent = isTimeout
        ? "Search timed out. Check your connection and try again."
        : "Search could not load right now.";

      var retry = document.createElement("button");
      retry.type = "button";
      retry.className = "live-search-action";
      retry.setAttribute("data-search-retry", "true");
      retry.textContent = "Try again";
      retry.addEventListener("click", function () {
        var current = input.value.trim();
        if (!current) {
          closePanel();
          return;
        }
        runFetch(current, true);
      });

      wrap.appendChild(msg);
      wrap.appendChild(retry);
      panel.appendChild(wrap);
      setExpanded(true);
      announce(msg.textContent);
    }

    function parsePayload(data) {
      if (!data || typeof data !== "object" || !Array.isArray(data.games)) return null;
      var games = [];
      for (var i = 0; i < data.games.length; i++) {
        var g = data.games[i];
        if (
          !g ||
          typeof g.slug !== "string" ||
          typeof g.name !== "string" ||
          !SLUG_RE.test(g.slug)
        ) {
          continue;
        }
        games.push({
          slug: g.slug,
          name: g.name,
          releaseYear: typeof g.releaseYear === "string" ? g.releaseYear : null,
          platforms: Array.isArray(g.platforms) ? g.platforms : [],
          genres: Array.isArray(g.genres) ? g.genres : [],
          priceUsdCents: typeof g.priceUsdCents === "number" ? g.priceUsdCents : null,
          stores: Array.isArray(g.stores) ? g.stores : [],
        });
      }
      return { games: games, hasMore: data.hasMore === true };
    }

    function runFetch(query, force) {
      var trimmed = query.trim();
      if (!trimmed) {
        closePanel();
        return;
      }
      if (trimmed.length > MAX_LENGTH) {
        closePanel();
        announce("Search is limited to " + MAX_LENGTH + " characters.");
        return;
      }
      var lower = trimmed.toLowerCase();
      if (!force) {
        var cached = lookupCached(lower);
        if (cached) {
          renderedSeq = ++requestSeq;
          renderResults(trimmed, cached.games, cached.hasMore);
          return;
        }
      }

      abortActive();
      var seq = ++requestSeq;
      var controller = typeof AbortController !== "undefined" ? new AbortController() : null;
      activeController = controller;
      activeQueryLower = lower;
      var timedOut = false;
      var timeoutId = setTimeout(function () {
        timedOut = true;
        if (controller) {
          try {
            controller.abort();
          } catch (_err) {}
        }
      }, REQUEST_TIMEOUT_MS);

      root.setAttribute("aria-busy", "true");

      void fetch(endpointUrl(trimmed), {
        headers: { Accept: "application/json" },
        credentials: "same-origin",
        signal: controller ? controller.signal : undefined,
      })
        .then(function (response) {
          if (!response.ok) throw new Error("HTTP_" + response.status);
          return response.json();
        })
        .then(function (raw) {
          clearTimeout(timeoutId);
          if (activeController === controller) {
            activeController = null;
            activeQueryLower = "";
            root.removeAttribute("aria-busy");
          }
          var parsed = parsePayload(raw);
          if (!parsed) throw new Error("INVALID_PAYLOAD");
          cacheSet(lower, parsed);

          var latestTrimmed = input.value.trim();
          var latestLower = latestTrimmed.toLowerCase();
          if (!latestTrimmed) {
            closePanel();
            return;
          }
          if (seq < renderedSeq) return;
          if (latestLower === lower) {
            renderedSeq = seq;
            renderResults(latestTrimmed, parsed.games, parsed.hasMore);
            return;
          }
          if (!parsed.hasMore && latestLower.indexOf(lower) !== -1) {
            var narrowed = lookupCached(latestLower);
            if (narrowed) {
              renderedSeq = seq;
              renderResults(latestTrimmed, narrowed.games, narrowed.hasMore);
            }
            return;
          }
          if (latestLower.indexOf(lower) !== -1) {
            runFetch(latestTrimmed, false);
          }
        })
        .catch(function (err) {
          clearTimeout(timeoutId);
          if (activeController === controller) {
            activeController = null;
            activeQueryLower = "";
            root.removeAttribute("aria-busy");
          }
          if (err && err.name === "AbortError" && !timedOut) return;
          var latestTrimmed = input.value.trim();
          if (!latestTrimmed || seq < renderedSeq) return;
          if (
            latestTrimmed.toLowerCase() !== lower &&
            latestTrimmed.toLowerCase().indexOf(lower) === -1
          ) {
            return;
          }
          renderedSeq = seq;
          renderError(latestTrimmed, timedOut);
        });
    }

    function scheduleSearch(rawValue, immediate) {
      clearDebounce();
      var trimmed = rawValue.trim();
      if (!trimmed) {
        abortActive();
        lastRenderedQuery = "";
        closePanel();
        return;
      }
      if (trimmed.length > MAX_LENGTH) {
        abortActive();
        closePanel();
        return;
      }
      var lower = trimmed.toLowerCase();
      var cached = lookupCached(lower);
      if (cached) {
        abortActive();
        renderedSeq = ++requestSeq;
        renderResults(trimmed, cached.games, cached.hasMore);
        return;
      }
      if (activeController && activeQueryLower && lower.indexOf(activeQueryLower) === 0) {
        debounceTimer = setTimeout(function () {
          debounceTimer = null;
          var latest = input.value.trim();
          if (latest && latest.toLowerCase() !== lastRenderedQuery && !activeController) {
            runFetch(latest, false);
          }
        }, DEBOUNCE_MS);
        return;
      }
      if (activeController && activeQueryLower && lower.indexOf(activeQueryLower) !== 0) {
        abortActive();
      }
      if (immediate || (trimmed.length >= 3 && !activeController)) {
        runFetch(trimmed, false);
        return;
      }
      debounceTimer = setTimeout(function () {
        debounceTimer = null;
        runFetch(input.value, false);
      }, DEBOUNCE_MS);
    }

    input.addEventListener("compositionstart", function () {
      composing = true;
      clearDebounce();
    });

    input.addEventListener("compositionend", function () {
      composing = false;
      scheduleSearch(input.value, false);
    });

    input.addEventListener("input", function () {
      if (composing) return;
      scheduleSearch(input.value, false);
    });

    input.addEventListener("focus", function () {
      var trimmed = input.value.trim();
      if (trimmed && panel.hidden) {
        scheduleSearch(trimmed, true);
      }
    });

    input.addEventListener("keydown", function (event) {
      if (composing || event.isComposing) return;
      if (event.key === "ArrowDown") {
        if (currentOptions.length) {
          event.preventDefault();
          setExpanded(true);
          setActiveIndex(activeIndex < 0 ? 0 : activeIndex + 1);
        } else if (input.value.trim()) {
          event.preventDefault();
          scheduleSearch(input.value, true);
        }
      } else if (event.key === "ArrowUp") {
        if (currentOptions.length) {
          event.preventDefault();
          setExpanded(true);
          setActiveIndex(activeIndex < 0 ? currentOptions.length - 1 : activeIndex - 1);
        }
      } else if (event.key === "Home" && currentOptions.length && !panel.hidden) {
        event.preventDefault();
        setActiveIndex(0);
      } else if (event.key === "End" && currentOptions.length && !panel.hidden) {
        event.preventDefault();
        setActiveIndex(currentOptions.length - 1);
      } else if (event.key === "Escape") {
        if (!panel.hidden) {
          event.preventDefault();
          setExpanded(false);
        }
      } else if (event.key === "Enter" && activeIndex >= 0 && currentOptions[activeIndex]) {
        event.preventDefault();
        currentOptions[activeIndex].click();
      }
    });

    root.addEventListener("focusout", function (event) {
      var next = event.relatedTarget;
      if (next && root.contains(next)) return;
      setExpanded(false);
    });

    var initial = input.value.trim();
    if (initial && (document.activeElement === input || input.value !== input.defaultValue)) {
      scheduleSearch(initial, initial.length >= 3);
    }
  }
  if (document.querySelector("[data-games-search]")) {
    init();
  } else {
    document.addEventListener("DOMContentLoaded", init, { once: true });
  }
})();
