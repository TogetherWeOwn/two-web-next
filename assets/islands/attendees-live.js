(function () {
  var STALE_TESTID = "event-attendees-stale";
  var staleSelector = '[data-testid="' + STALE_TESTID + '"]';
  var RETRY_TESTID = "event-attendees-retry";
  var UPDATED = "going-count-updated";
  var READ_DEADLINE_MS = 5000;
  var RETRY_DELAY_MS = 1000;
  var MAX_ATTEMPTS = 2;
  var current = null;
  var canTimeout = typeof setTimeout !== "undefined" && typeof clearTimeout !== "undefined";
  var canAbort = typeof AbortController !== "undefined";

  var root = document.documentElement;
  if (root) {
    if (root.getAttribute("data-attendees-live-ready") === "1") return;
    root.setAttribute("data-attendees-live-ready", "1");
  }

  function pageEventKey() {
    var mount =
      document.querySelector('[data-island="rsvp-button"]') ||
      document.querySelector('[data-island="going-count"]');
    var key = mount && mount.getAttribute("data-event-key");
    if (key) return key;
    try {
      var path = (typeof location !== "undefined" && (location.pathname || location.href)) || "";
      var match = /\/e\/([^/?#]+)/.exec(path);
      if (match) return decodeURIComponent(match[1]);
    } catch (_locationUnreadable) {}
    return null;
  }

  var ATTENDEE_PAGE_SIZE = 100;
  function rosterQuery() {
    var result = new URLSearchParams();
    try {
      var search = typeof location !== "undefined" ? location.search || "" : "";
      var params = new URLSearchParams(search);
      var raw = params.get("attendees");
      var page = Number(raw);
      if (
        /^[1-9]\d*$/.test(raw || "") &&
        Number.isSafeInteger(page) &&
        Number.isSafeInteger((page - 1) * ATTENDEE_PAGE_SIZE) &&
        page > 1
      )
        result.set("attendees", raw);
      decodeURIComponent(search);
      var pages = params.getAll("archivePage");
      var queries = params.getAll("archiveQuery");
      if (
        pages.length === 1 &&
        queries.length <= 1 &&
        pages[0].length <= 16 &&
        Array.from(queries[0] || "").length <= 255
      ) {
        result.set("archivePage", pages[0]);
        if (queries.length) result.set("archiveQuery", queries[0]);
      }
    } catch (_searchUnreadable) {}
    var query = result.toString();
    return query ? "?" + query : "";
  }

  function findSection(doc) {
    var scope = doc || document;
    if (!scope || typeof scope.querySelector !== "function") return null;
    var identities = ["attendees", "roster-empty", "roster-guest-nudge", "roster-members-only"];
    for (var i = 0; i < identities.length; i++) {
      var section = scope.querySelector('[data-testid="event-' + identities[i] + '"]');
      if (section) return section;
    }
    return null;
  }

  function clearStale() {
    var stale = null;
    try {
      stale = document.querySelector(staleSelector);
    } catch (_staleLookupIgnored) {
      stale = null;
    }
    if (!stale) return;
    var refocus = focusedInside(stale);
    try {
      if (stale.parentNode) stale.parentNode.removeChild(stale);
      else if (stale.remove) stale.remove();
      if (refocus) {
        var fallback = document.querySelector("main");
        if (fallback && typeof fallback.focus === "function") fallback.focus();
      }
    } catch (_staleRemoveIgnored) {}
  }

  function showStale(key, reference) {
    try {
      if (document.querySelector(staleSelector)) return;
    } catch (_guardLookupIgnored) {}
    var note = null;
    try {
      note = document.createElement("p");
    } catch (_createIgnored) {
      return;
    }
    note.setAttribute("role", "status");
    note.setAttribute("data-testid", STALE_TESTID);
    note.textContent =
      "Attendees could not refresh. " + (reference ? "Reference: " + reference + " " : "");
    var retry = null;
    try {
      retry = document.createElement("button");
    } catch (_retryCreateIgnored) {
      retry = null;
    }
    if (retry) {
      retry.setAttribute("type", "button");
      retry.setAttribute("data-testid", RETRY_TESTID);
      retry.textContent = "Try again";
      retry.addEventListener("click", function () {
        refresh(key);
      });
      note.appendChild(retry);
    }
    var host = findSection();
    try {
      if (host) host.appendChild(note);
      else mountWhereRosterLives(note);
    } catch (_signalMountIgnored) {}
  }

  function mountWhereRosterLives(node) {
    var anchor = null;
    try {
      anchor = document.querySelector(".event-discovery");
    } catch (_anchorLookupIgnored) {
      anchor = null;
    }
    try {
      if (anchor && anchor.parentNode) {
        anchor.parentNode.insertBefore(node, anchor);
        return true;
      }
    } catch (_anchorInsertIgnored) {}
    var main = null;
    try {
      main = document.querySelector("main");
    } catch (_mainLookupIgnored) {
      main = null;
    }
    try {
      if (main) {
        main.appendChild(node);
        return true;
      }
    } catch (_mainInsertIgnored) {}
    try {
      if (document.body) {
        document.body.appendChild(node);
        return true;
      }
    } catch (_bodyInsertIgnored) {}
    return false;
  }

  function restoreFocusAfterSwap(section) {
    var target;
    try {
      target = section.querySelector("h2") || section;
    } catch (_headingLookupIgnored) {
      target = section;
    }
    try {
      target?.setAttribute?.("tabindex", "-1");
    } catch (_tabindexIgnored) {}
    try {
      target?.focus?.();
    } catch (_focusIgnored) {}
  }

  function focusedInside(node) {
    try {
      if (!node || typeof node.contains !== "function") return false;
      var active = document.activeElement;
      if (!active) return false;
      return node.contains(active);
    } catch (_focusLookupIgnored) {
      return false;
    }
  }
  function adopt(node) {
    try {
      if (typeof document.importNode === "function") {
        var imported = document.importNode(node, true);
        if (imported) return imported;
      }
    } catch (_importIgnored) {}
    return node;
  }

  function swapFromHtml(html, key) {
    var parsed = null;
    try {
      parsed = new DOMParser().parseFromString(html, "text/html");
    } catch (_parseIgnored) {
      return false;
    }
    if (!parsed || !parsed.querySelector) return false;
    var admitted = false;
    try {
      var mounts = parsed.querySelectorAll("[data-event-key]");
      for (var i = 0; mounts && i < mounts.length; i++) {
        var mountKey = null;
        try {
          mountKey = mounts[i].getAttribute("data-event-key");
        } catch (_keyUnreadable) {
          mountKey = null;
        }
        if (mountKey === key) {
          admitted = true;
          break;
        }
      }
    } catch (_admissionIgnored) {
      admitted = false;
    }
    if (!admitted) return false;
    var fresh = findSection(parsed);
    var old = findSection();
    if (fresh && old) {
      var refocus = focusedInside(old);
      try {
        if (!old.parentNode) return false;
        var adopted = adopt(fresh);
        old.parentNode.replaceChild(adopted, old);
        if (refocus) restoreFocusAfterSwap(adopted);
        return true;
      } catch (_replaceIgnored) {
        return false;
      }
    }
    if (fresh && !old) {
      var staleForFocus = null;
      try {
        staleForFocus = document.querySelector(staleSelector);
      } catch (_staleFocusLookupIgnored) {
        staleForFocus = null;
      }
      var refocusAfterInsert = focusedInside(staleForFocus);
      try {
        var node2 = adopt(fresh);
        if (!mountWhereRosterLives(node2)) return false;
        if (refocusAfterInsert) restoreFocusAfterSwap(node2);
        return true;
      } catch {
        return false;
      }
    }
    if (!fresh && old) {
      var refocusAfterPrune = focusedInside(old);
      try {
        if (old.parentNode) old.parentNode.removeChild(old);
        else if (old.remove) old.remove();
        else return false;
        if (refocusAfterPrune) {
          try {
            var fallback = document.querySelector("main");
            if (fallback && typeof fallback.focus === "function") fallback.focus();
          } catch (_fallbackFocusIgnored) {}
        }
        return true;
      } catch (_pruneIgnored) {
        return false;
      }
    }
    return true;
  }

  function clearStateTimeout(state) {
    if (state.tmr !== null && state.tmr !== undefined) {
      try {
        clearTimeout(state.tmr);
      } catch (_clearIgnored) {}
      state.tmr = null;
    }
  }

  function onFailure(state, reference) {
    if (current !== state) return;
    clearStateTimeout(state);
    if (state.seq < MAX_ATTEMPTS && canTimeout) {
      state.seq += 1;
      state.retry = setTimeout(function () {
        if (current !== state) return;
        state.retry = null;
        attempt(state);
      }, RETRY_DELAY_MS);
    } else {
      current = null;
      showStale(state.key, reference);
    }
  }

  function attempt(state) {
    var ownedAttempt = state.seq;
    var controller = null;
    if (canAbort) {
      try {
        controller = new AbortController();
      } catch (_abortConstructIgnored) {}
    }
    state.ctrl = controller;
    if (canTimeout) {
      state.tmr = setTimeout(function () {
        if (current !== state || state.seq !== ownedAttempt) return;
        // Abort first so a real transport rejects into the failure path;
        // then settle here regardless: an abort-ignoring transport (or a
        // throwing abort) must not hang recovery past the deadline. The
        // later abort rejection re-enters onFailure with a stale attempt
        // number and is fenced there. Abort stays best effort.
        if (controller) {
          try {
            controller.abort();
          } catch (_deadlineAbortIgnored) {}
        }
        onFailure(state);
      }, READ_DEADLINE_MS);
    }
    var options = {
      method: "GET",
      headers: {
        accept: "text/html",
        "x-two-island": "attendees-live",
      },
      credentials: "same-origin",
    };
    if (controller) options.signal = controller.signal;
    fetch("/e/" + encodeURIComponent(state.key) + rosterQuery(), options).then(
      function (res) {
        if (current !== state || state.seq !== ownedAttempt) return;
        if (!res || !res.ok) {
          onFailure(state, res?.headers?.get?.("x-request-id"));
          return;
        }
        var text = null;
        try {
          text = res.text();
        } catch (_bodyReadIgnored) {
          onFailure(state);
          return;
        }
        if (!text || typeof text.then !== "function") {
          onFailure(state);
          return;
        }
        text.then(
          function (html) {
            if (current !== state || state.seq !== ownedAttempt) return;
            clearStateTimeout(state);
            var ok = false;
            try {
              ok = swapFromHtml(html, state.key);
            } catch (_swapIgnored) {
              ok = false;
            }
            if (!ok) {
              onFailure(state);
              return;
            }
            clearStale();
            current = null;
          },
          function () {
            if (current !== state || state.seq !== ownedAttempt) return;
            onFailure(state);
          },
        );
      },
      function () {
        if (current !== state || state.seq !== ownedAttempt) return;
        onFailure(state);
      },
    );
  }

  function refresh(key) {
    var pageKey = pageEventKey();
    if (!key) key = pageKey;
    if (!key) return;
    if (pageKey && key !== pageKey) return;
    if (current) {
      if (current.retry) {
        try {
          clearTimeout(current.retry);
        } catch (_supersedeClearIgnored) {}
      }
      clearStateTimeout(current);
      if (current.ctrl) {
        try {
          current.ctrl.abort();
        } catch (_supersedeAbortIgnored) {}
      }
    }
    var state = { key: key, seq: 1, ctrl: null, tmr: null, retry: null };
    current = state;
    attempt(state);
  }

  document.addEventListener(UPDATED, function (ev) {
    var detail = (ev && ev.detail) || {};
    if (!detail.eventKey) return;
    refresh(detail.eventKey);
  });
})();
