(function () {
  if (window.TwoAuth) return;
  var channel = null;
  var timer = null;
  var inflight = null;
  var controller = null;
  var queued = false;
  var last = 0;
  var expired = false;
  var storageKey = "two:auth-recheck";
  var profileStorageKey = "two:profile-recheck";

  function recoveryUrl() {
    return "/auth/recover?next=" + encodeURIComponent(location.pathname + location.search);
  }
  function publish() {
    if (channel) channel.postMessage("recheck");
    else {
      try {
        localStorage.setItem(storageKey, String(Date.now()));
      } catch {}
    }
  }
  function loseSession() {
    if (expired) return;
    expired = true;
    var event = new CustomEvent("two:session-expired", {
      cancelable: true,
      detail: { recoveryUrl: recoveryUrl() },
    });
    if (window.dispatchEvent(event)) location.reload();
  }
  function check() {
    if (expired) return Promise.resolve(false);
    if (inflight) {
      queued = true;
      return inflight;
    }
    last = Date.now();
    var request = new AbortController();
    var timeout;
    var budget = new Promise(function (resolve) {
      timeout = setTimeout(function () {
        request.abort();
        resolve(null);
      }, 4000);
    });
    var answer = fetch("/auth/status", {
      credentials: "same-origin",
      cache: "no-store",
      redirect: "manual",
      signal: request.signal,
    })
      .then(function (response) {
        if (!response.ok) return null;
        return response.json().then(function (body) {
          if (Object.keys(body).length !== 1 || typeof body.authenticated !== "boolean")
            return null;
          return body.authenticated;
        });
      })
      .catch(function () {
        return null;
      });
    controller = request;
    inflight = Promise.race([answer, budget]).then(function (value) {
      clearTimeout(timeout);
      inflight = null;
      controller = null;
      if (value === false) loseSession();
      if (queued) {
        queued = false;
        schedule();
      }
      return value;
    });
    return inflight;
  }
  function schedule() {
    if (timer !== null || expired) return;
    timer = setTimeout(
      function () {
        timer = null;
        void check();
      },
      Math.max(100, 1000 - (Date.now() - last)),
    );
  }
  function recheckProfile() {
    window.dispatchEvent(new CustomEvent("two:auth-recheck"));
  }
  function recheck() {
    // Let private views hide immediately, before the throttled status check.
    recheckProfile();
    schedule();
  }
  function connect() {
    if (channel || typeof BroadcastChannel === "undefined") return;
    try {
      channel = new BroadcastChannel("two:auth");
      channel.onmessage = function (event) {
        if (event.data === "recheck") recheck();
      };
    } catch {
      channel = null;
    }
  }
  window.TwoAuth = {
    check: check,
    recoveryUrl: recoveryUrl,
    notify: publish,
    expired: loseSession,
  };
  connect();
  window.addEventListener("focus", schedule);
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible") schedule();
  });
  window.addEventListener("storage", function (event) {
    if (event.key === storageKey && event.newValue) recheck();
    if (event.key === profileStorageKey && event.newValue) recheckProfile();
  });
  window.addEventListener("pagehide", function () {
    if (channel) {
      channel.close();
      channel = null;
    }
    clearTimeout(timer);
    timer = null;
    if (controller) controller.abort();
  });
  window.addEventListener("pageshow", function (event) {
    if (event.persisted) {
      connect();
      schedule();
    }
  });

  var form = document.querySelector('form[action="/logout"]');
  if (form) {
    var signingOut = false;
    var button = form.querySelector('[type="submit"]');
    var failureNotice = null;
    function showFailure(testId, message) {
      signingOut = false;
      form.removeAttribute("aria-busy");
      if (button) button.disabled = false;
      failureNotice = document.createElement("p");
      failureNotice.className = "notice";
      failureNotice.setAttribute("data-testid", testId);
      failureNotice.setAttribute("role", "alert");
      failureNotice.setAttribute("tabindex", "-1");
      failureNotice.textContent = message;
      form.appendChild(failureNotice);
      failureNotice.focus();
    }
    form.addEventListener("submit", function (event) {
      if (event.defaultPrevented) return;
      event.preventDefault();
      if (signingOut) return;
      signingOut = true;
      if (failureNotice) failureNotice.remove();
      form.setAttribute("aria-busy", "true");
      if (button) button.disabled = true;
      var timedOut = false;
      var deadline = setTimeout(function () {
        timedOut = true;
        showFailure("logout-unconfirmed", "Sign-out not confirmed. Please try again.");
      }, 10000);
      fetch("/logout", { method: "POST", credentials: "same-origin", redirect: "manual" })
        .then(function (response) {
          clearTimeout(deadline);
          var confirmed = response.type === "opaqueredirect" || response.status === 303;
          if (timedOut) {
            // The member may have signed in again since, so profiles recheck instead of closing.
            // Other windows are told only that, because an auth recheck can reload them.
            if (confirmed) {
              recheckProfile();
              try {
                localStorage.setItem(profileStorageKey, String(Date.now()));
              } catch {}
            }
            return;
          }
          if (confirmed) {
            // publish() reaches other tabs. Unsaved edits can cancel this tab's navigation.
            window.dispatchEvent(new CustomEvent("two:signed-out"));
            publish();
            location.assign("/");
          } else {
            showFailure("logout-error", "Could not sign out. Please try again.");
          }
        })
        .catch(function () {
          clearTimeout(deadline);
          if (timedOut) return;
          showFailure("logout-error", "Could not sign out. Please try again.");
        });
    });
  }
})();
