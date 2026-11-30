import { overlapSummary, plannerPath, planSquad, REGIONS } from "../../src/timezone-planner";

const planner = document.querySelector("[data-timezone-planner]");
if (planner) {
  const form = planner.querySelector("form");
  const regions = [...form.querySelectorAll('select[name="region"]')];
  const date = form.elements.namedItem("date");
  const start = form.elements.namedItem("at");
  const [shared, other] = start.querySelectorAll("optgroup");
  const players = [...form.querySelectorAll("[data-player]")];
  const overlap = form.querySelector("[data-overlap]");
  const feedback = planner.querySelector("[data-copy-status]");
  const shareField = planner.querySelector("[data-share-field]");
  const shareUrl = shareField.querySelector("input");
  const example = planner.querySelector("[data-example]");

  function formQuery() {
    return new URLSearchParams(new FormData(form));
  }

  function sync(query, updateAddress = true) {
    const plan = planSquad(query);
    copyRequest += 1;
    regions.forEach((field, i) => {
      field.value = plan.regions[i] ?? "";
    });
    date.value = plan.date;
    shared.replaceChildren();
    other.replaceChildren();
    for (const slot of plan.slots) {
      const group = slot.shared ? shared : other;
      group.append(new Option(slot.label, String(slot.at / 1000)));
    }
    shared.hidden = !shared.childElementCount;
    other.hidden = !other.childElementCount;
    start.value = String(plan.at / 1000);

    const summary = overlapSummary(plan);
    if (overlap.textContent !== summary) overlap.textContent = summary;
    players.forEach((row, i) => {
      const region = plan.regions[i];
      row.hidden = !region;
      row.querySelector("dt").textContent = region ? REGIONS[region].label : "";
      row.querySelector("dd").textContent = plan.localTimes[i] ?? "";
    });
    for (const timestamp of plan.timestamps) {
      document.getElementById(`planner-copy-${timestamp.style}`).textContent = timestamp.code;
    }
    const path = plannerPath(plan);
    shareUrl.value = new URL(path, location.origin).href;
    feedback.textContent = "";
    if (updateAddress) history.replaceState(history.state, "", path + location.hash);
  }

  let copyRequest = 0;
  let lastMessage = "";
  async function copy(target) {
    const request = ++copyRequest;
    const link = target === shareUrl;
    const text = link ? target.value : target.textContent;
    let message;
    try {
      await navigator.clipboard.writeText(text);
      if (request !== copyRequest) return;
      message = link ? "Squad link copied." : `Copied ${text}`;
    } catch {
      if (request !== copyRequest) return;
      if (link) shareField.hidden = false;
      message = link
        ? "Clipboard unavailable. Select the squad link to copy it."
        : "Clipboard unavailable. Select the timestamp text to copy it.";
    }
    if (lastMessage === message) message += "\u00a0";
    feedback.textContent = lastMessage = message;
  }

  form.addEventListener("change", () => {
    if (date.validity.valid) sync(formQuery());
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    sync(formQuery());
  });
  example.addEventListener("click", (event) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
      return;
    event.preventDefault();
    sync(new URL(example.href).searchParams);
    start.focus();
  });

  if ("CommandEvent" in window) {
    planner.addEventListener(
      "command",
      (event) => {
        if (event.command === "--copy") void copy(event.target);
      },
      true,
    );
  } else {
    for (const button of planner.querySelectorAll("[commandfor]")) {
      button.addEventListener("click", () => {
        const target = document.getElementById(button.getAttribute("commandfor"));
        if (target) void copy(target);
      });
    }
  }

  // Start from SSR control values so a cached page retains its rendered date.
  sync(formQuery(), false);
  form.querySelector('button[type="submit"]').hidden = true;
  for (const button of planner.querySelectorAll("[commandfor]")) button.hidden = false;
}
