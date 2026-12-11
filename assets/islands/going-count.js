// GoingCount island binder (board-9689, slice 1).
//
// Progressive enhancement over the SSR badge in `renderGoingCount`:
// listens for the `going-count-updated` CustomEvent broadcast by the
// rsvp-button island after every successful write, then re-reads the
// aggregate from GET /events.json and patches the count + announcement
// nodes in place (no full re-render).
//
// Budget: one GET per answered event; non-matching keys fire nothing.
// No polling. A failed refresh keeps the last known-good numbers but visibly
// qualifies them as stale (a polite note with last-saved context plus one
// explicit aggregate-only retry); the optimistic answer on the button island
// is the member-visible write confirmation, and a confirmed RSVP state is
// never retracted by a later read failure.

(function () {
  var MOUNT = '[data-island="going-count"]';
  var EVENT = "going-count-updated";
  var REFRESHED = "going-count-refreshed";
  var URL = "/events.json";
  var READ_DEADLINE_MS = 5000;
  var STALE_TESTID = "event-going-count-stale";
  var RETRY_TESTID = "event-going-count-retry";
  var STALE_COPY = " Going count could not refresh. Showing the last saved count. ";
  var latest = new Map();
  var inflight = new Map();
  // Harnesses with a partial fake clock (setTimeout only) get the
  // pre-deadline behavior. AbortController is universal in browsers; a
  // harness without it still gets ownership supersede, only the network
  // abort is skipped.
  var canTimeout = typeof setTimeout !== "undefined" && typeof clearTimeout !== "undefined";
  var canAbort = typeof AbortController !== "undefined";

  var root = document.documentElement;
  if (root) {
    if (root.getAttribute("data-going-count-ready") === "1") return;
    root.setAttribute("data-going-count-ready", "1");
  }

  function announcementText(state) {
    switch (state) {
      case "going":
        return "You're going.";
      case "waitlisted":
        return "You're on the waitlist.";
      case "none":
        return "RSVP removed.";
      default:
        return "";
    }
  }

  function countText(going, capacity) {
    return capacity !== null && capacity !== undefined && capacity !== ""
      ? going + " of " + capacity + " going"
      : going + " going";
  }

  function capacityFor(row, node) {
    var capacity;
    if (Object.prototype.hasOwnProperty.call(row, "capacity")) {
      capacity = row.capacity;
    } else {
      var raw = node.getAttribute("data-capacity");
      if (raw === null || (raw !== "" && !/^\d+$/.test(raw))) return;
      capacity = raw === "" ? null : Number(raw);
    }
    if (capacity === null || (Number.isSafeInteger(capacity) && capacity > 0)) return capacity;
  }

  function spotsLeftText(going, capacity) {
    var left = Math.max(0, capacity - going);
    return left <= 0 ? "Full" : left + " of " + capacity + " spots left";
  }

  function releaseRead(key, request) {
    var current = inflight.get(key);
    if (current && current.request === request) {
      if (current.timeout !== null) clearTimeout(current.timeout);
      inflight.delete(key);
    }
  }

  function nodesForKey(key) {
    var nodes = [];
    try {
      document.querySelectorAll(MOUNT).forEach(function (node) {
        if (node.getAttribute("data-event-key") === key) nodes.push(node);
      });
    } catch (_nodesLookupIgnored) {}
    return nodes;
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

  function clearStale() {
    var stale = null;
    try {
      stale = document.querySelector('[data-testid="' + STALE_TESTID + '"]');
    } catch (_staleLookupIgnored) {
      stale = null;
    }
    if (!stale) return;
    var refocus = focusedInside(stale);
    try {
      if (stale.parentNode) stale.parentNode.removeChild(stale);
      else if (typeof stale.remove === "function") stale.remove();
      if (refocus) {
        // Recovery removed the focused retry: <main> is already focusable;
        // never steal focus that moved away while the read was pending.
        var fallback = document.querySelector("main");
        if (fallback && typeof fallback.focus === "function") fallback.focus();
      }
    } catch (_staleRemoveIgnored) {}
  }

  function revealSeatCount(nodes) {
    nodes.forEach(function (node) {
      if (node.getAttribute("data-seat-refresh") === "refreshing") {
        node.setAttribute("data-seat-refresh", "ready");
      }
    });
  }

  function showStale(key, nodes, reference) {
    revealSeatCount(nodes);
    try {
      if (document.querySelector('[data-testid="' + STALE_TESTID + '"]')) return;
    } catch (_guardLookupIgnored) {}
    var note = null;
    try {
      note = document.createElement("span");
    } catch (_createIgnored) {
      return;
    }
    note.setAttribute("role", "status");
    note.setAttribute("data-testid", STALE_TESTID);
    note.textContent = reference ? STALE_COPY + " Reference: " + reference : STALE_COPY;
    var retry = null;
    try {
      retry = document.createElement("button");
    } catch (_retryCreateIgnored) {
      // Fall through with retry null: the stale note still renders, only the
      // manual retry control is missing, and the next broadcast retries.
      retry = null;
    }
    if (retry) {
      retry.setAttribute("type", "button");
      retry.setAttribute("data-testid", RETRY_TESTID);
      retry.textContent = "Try again";
      retry.addEventListener("click", function () {
        // Aggregate-only retry: the same keyed GET, never an RSVP write, and
        // no viewer state to replay. Nodes re-resolve at click time so a
        // re-rendered badge still shares the one read.
        var current = nodesForKey(key);
        if (current.length) refresh(current, key);
      });
      try {
        note.appendChild(retry);
      } catch (_retryMountIgnored) {}
    }
    var host = nodes && nodes[0];
    try {
      if (host && typeof host.appendChild === "function") host.appendChild(note);
    } catch (_signalMountIgnored) {}
  }

  function refresh(nodes, key, state) {
    nodes.forEach(function (node) {
      if (node.getAttribute("data-seat-refresh") === "initial") {
        node.setAttribute("data-seat-refresh", "refreshing");
      }
    });
    var prev = inflight.get(key);
    if (prev) {
      if (prev.timeout !== null) clearTimeout(prev.timeout);
      if (prev.controller) {
        try {
          prev.controller.abort();
        } catch {}
      }
    }
    var request = {};
    latest.set(key, request);
    // Best effort: a host whose AbortController construction throws must not
    // suppress the count read (or, on the shared broadcast chain, a later
    // island's read). Without a controller the deadline below still guards
    // the fetch and the late completion is fenced by the inflight check.
    var controller = null;
    if (canAbort) {
      try {
        controller = new AbortController();
      } catch (_countAbortConstructIgnored) {}
    }
    var timeout = null;
    if (canTimeout) {
      timeout = setTimeout(function () {
        var current = inflight.get(key);
        if (!current || current.request !== request) return;
        releaseRead(key, request);
        if (latest.get(key) === request) latest.delete(key);
        if (controller) {
          try {
            controller.abort();
          } catch {}
        }
        showStale(key, nodes);
      }, READ_DEADLINE_MS);
    }
    inflight.set(key, { request: request, controller: controller, timeout: timeout });
    fetch(URL + "?event_key=" + encodeURIComponent(key), {
      headers: { accept: "application/json" },
      signal: controller ? controller.signal : undefined,
    })
      .then(function (res) {
        if (!res.ok) {
          var error = new Error("Events unavailable");
          error.requestReference = res.headers?.get?.("x-request-id");
          throw error;
        }
        return res.json();
      })
      .then(function (rows) {
        try {
          if (latest.get(key) !== request) return;
          var list = Array.isArray(rows) ? rows : rows && rows.data;
          if (!Array.isArray(list)) {
            showStale(key, nodes);
            return;
          }
          var row = list.find(function (r) {
            return r && typeof r === "object" && !Array.isArray(r) && r.event_key === key;
          });
          if (!row || !Number.isSafeInteger(row.going_count) || row.going_count < 0) {
            showStale(key, nodes);
            return;
          }
          var occupancy = row.going_occupancy === undefined ? row.going_count : row.going_occupancy;
          if (!Number.isSafeInteger(occupancy) || occupancy < 0) {
            showStale(key, nodes);
            return;
          }
          // The keyed snapshot carries the current cap (`eventJson`); a
          // moderator capacity edit between SSR and refresh must move both
          // displays, not just the count. Any malformed snapshot capacity
          // rejects the row as a whole, like a malformed count. Rows without
          // the key are an older shape: each badge keeps its strictly
          // validated SSR cap instead.
          var fromSnapshot = row.capacity !== undefined;
          if (
            fromSnapshot &&
            row.capacity !== null &&
            (!Number.isSafeInteger(row.capacity) || row.capacity < 1)
          ) {
            showStale(key, nodes);
            return;
          }
          var snapshotCapacity = fromSnapshot ? row.capacity : null;
          var capacities = nodes.map(function (node) {
            if (fromSnapshot) return snapshotCapacity;
            return capacityFor(row, node);
          });
          nodes.forEach(function (node, index) {
            var capacity = capacities[index];
            if (capacity === undefined) return;
            node.setAttribute("data-capacity", capacity === null ? "" : String(capacity));
            var count = node.querySelector("[data-count]");
            var signedUp = node.getAttribute("data-signed-up") !== null;
            if (count) {
              count.textContent = signedUp
                ? row.going_count + " listed sign-up" + (row.going_count === 1 ? "" : "s")
                : countText(row.going_count, capacity);
            }
            var spots = node.querySelector("[data-spots]");
            if (capacity === null) {
              if (spots) {
                spots.hidden = true;
                if (!node.getAttribute("data-seat-refresh") && typeof spots.remove === "function")
                  spots.remove();
              }
            } else if (spots) {
              spots.hidden = false;
              spots.textContent = spotsLeftText(occupancy, capacity);
            }
            var ann = node.querySelector("[data-announcement]");
            if (ann && state && !signedUp) {
              var t = announcementText(state);
              ann.textContent = t ? t + " " : "";
            }
          });
          var capacity = capacities[0];
          if (
            capacity === undefined ||
            !capacities.every(function (value) {
              return value === capacity;
            })
          ) {
            showStale(key, nodes);
            return;
          }
          // Authoritative success: the numbers are current again, so the stale
          // qualification (if any) clears. A focused retry hands to <main>;
          // focus that moved away is never stolen.
          revealSeatCount(nodes);
          clearStale();
          document.dispatchEvent(
            new CustomEvent(REFRESHED, {
              detail: {
                eventKey: key,
                goingCount: row.going_count,
                goingOccupancy: occupancy,
                capacity: capacity,
              },
            }),
          );
        } finally {
          releaseRead(key, request);
        }
      })
      .catch(function (error) {
        releaseRead(key, request);
        if (latest.get(key) === request) showStale(key, nodes, error?.requestReference);
      });
  }

  document.addEventListener(EVENT, function (ev) {
    var detail = (ev && ev.detail) || {};
    var nodes = nodesForKey(detail.eventKey);
    if (nodes.length) refresh(nodes, detail.eventKey, detail.viewerState);
  });
})();
