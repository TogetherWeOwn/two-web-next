(function () {
  "use strict";
  function query(selector) {
    return document.querySelector(selector);
  }
  var editor = query("[data-event-editor]");
  if (!editor) return;

  function snapshot() {
    return new URLSearchParams(new FormData(editor)).toString();
  }

  var initial = snapshot();
  var draft = editor.hasAttribute("data-event-draft");
  var summary = draft && query("[data-admin-validation-summary]");
  if (summary) summary.focus();
  var saving = false;
  var leavingForRecovery = false;
  var SUBMIT_LOCK_MS = 10000;
  var locked = false;
  var lockTimer = null;
  var status = query("[data-admin-save-status]");
  function announce(message) {
    if (status) status.textContent = message;
  }
  function unlock() {
    clearTimeout(lockTimer);
    lockTimer = null;
    locked = false;
    saving = false;
    editor.removeAttribute("aria-busy");
  }
  editor.addEventListener("submit", function (event) {
    if (locked) {
      event.preventDefault();
      announce("Already saving. Please wait.");
      return;
    }
    saving = true;
    locked = true;
    editor.setAttribute("aria-busy", "true");
    announce("Saving… Please wait.");
    lockTimer = setTimeout(function () {
      unlock();
      announce("Saving is not confirmed. Check the saved record before resubmitting.");
    }, SUBMIT_LOCK_MS);
  });
  window.addEventListener("pageshow", function () {
    leavingForRecovery = false;
    unlock();
    announce("");
    // Persisted form values can be restored after pageshow, without edit events.
    if (reviewLink) setTimeout(syncReview, 0);
  });
  function samePath(raw) {
    // A single leading slash with no backslash or whitespace is rooted on
    // this origin; it cannot be a protocol-relative or scheme URL.
    if (
      typeof raw !== "string" ||
      /[\s\x00-\x1f\x7f\\]/.test(raw) ||
      raw[0] !== "/" ||
      raw[1] === "/"
    )
      return null;
    return raw;
  }
  // The approved join notice (src/join-notice.ts). test/join-notice.test.ts keeps the wording in step.
  function joinNotice() {
    var p = document.createElement("p");
    p.className = "join-notice";
    [
      "TWO is open only to adults aged 18 or older who live outside the EU/EEA and the UK. By joining or signing in, you agree to our ",
      ["Terms of Use", "/terms"],
      " and ",
      ["Privacy Policy", "/privacy"],
      ".",
    ].forEach(function (part) {
      var node = document.createTextNode(part);
      if (typeof part !== "string") {
        node = document.createElement("a");
        node.textContent = part[0];
        node.href = part[1];
      }
      p.appendChild(node);
    });
    return p;
  }

  window.addEventListener("two:session-expired", function (event) {
    event.preventDefault();
    var detail = event.detail || {};
    var recoveryUrl =
      samePath(detail.recoveryUrl) ||
      "/auth/recover?next=" + encodeURIComponent(window.location.pathname + window.location.search);
    query('[data-testid="admin-session-expired"]')?.remove();
    var notice = document.createElement("div");
    notice.setAttribute("data-testid", "admin-session-expired");
    notice.setAttribute("role", "alert");
    notice.setAttribute("tabindex", "-1");
    notice.textContent = "Your session expired. Your changes are still here. ";
    var link = document.createElement("a");
    link.href = recoveryUrl;
    link.textContent = "Sign in again";
    link.addEventListener("click", function (clickEvent) {
      if (
        clickEvent.button !== 0 ||
        clickEvent.ctrlKey ||
        clickEvent.metaKey ||
        clickEvent.shiftKey ||
        clickEvent.altKey
      )
        return;
      leavingForRecovery = true;
      setTimeout(function () {
        leavingForRecovery = false;
      }, 0);
    });
    notice.appendChild(joinNotice());
    notice.appendChild(link);
    editor.parentNode.insertBefore(notice, editor);
    notice.focus();
  });
  var reviewLink = query('[data-testid="review-event"]');
  var reviewHref = reviewLink && reviewLink.href;
  function syncReview() {
    if (reviewLink)
      reviewLink.href = reviewHref + (draft || snapshot() !== initial ? "&unsaved=1" : "");
  }
  function onEdit() {
    saving = false;
    syncReview();
  }
  if (reviewLink) reviewLink.onclick = syncReview;
  syncReview();
  editor.addEventListener("input", onEdit);
  editor.addEventListener("change", onEdit);
  window.addEventListener("beforeunload", function (event) {
    if (saving || leavingForRecovery) {
      saving = leavingForRecovery = false;
      return;
    }
    if (!draft && snapshot() === initial) return;
    event.preventDefault();
    event.returnValue = "";
  });
})();
