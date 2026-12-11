// SSR leaves a link to Discord's widget page. Enhance it into the inline preview on request only, so /join never contacts Discord until the visitor asks.
(() => {
  const link = document.querySelector("[data-join-widget]");
  const preview = link && link.closest(".join-preview");
  if (!link || !preview) return;
  const slot = link.closest(".strap");
  let frame = null;
  let guidance = null;

  link.addEventListener("click", (event) => {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      event.altKey
    )
      return;
    event.preventDefault();
    if (frame) return;
    if (guidance) guidance.remove();
    frame = document.createElement("iframe");
    frame.title = "TWO Discord server preview";
    frame.src = link.getAttribute("href");
    frame.width = "350";
    frame.height = "500";
    frame.setAttribute("sandbox", "allow-scripts allow-same-origin");
    frame.setAttribute("referrerpolicy", "no-referrer");
    frame.setAttribute("data-testid", "join-widget");
    let loaded = false;
    let guided = false;
    const guide = (beside) => {
      if (guided) return;
      guided = true;
      const invite = document.querySelector('[data-testid="join-invite"]');
      const href = invite && invite.getAttribute("href");
      const message = document.createElement("p");
      guidance = message;
      message.setAttribute("data-testid", "join-widget-error");
      message.setAttribute("role", "status");
      message.setAttribute("tabindex", "-1");
      message.textContent = beside ? "Preview not showing? " : "The preview failed to load. ";
      let fallback = null;
      if (href) {
        fallback = document.createElement("a");
        fallback.setAttribute("href", href);
        fallback.textContent = "Join with an invite link.";
        message.appendChild(fallback);
      } else {
        message.textContent += "Join with an invite link.";
      }
      if (!beside) {
        frame.remove();
        frame = null;
        if (slot) slot.hidden = false;
      }
      preview.appendChild(message);
      const active = document.activeElement;
      if (!beside && (!active || active === document.body)) {
        (fallback || message).focus();
      }
    };
    const timer = setTimeout(() => guide(loaded), 8000);
    frame.addEventListener("load", () => {
      if (guided || loaded) return;
      loaded = true;
      const active = document.activeElement;
      if (!active || active === document.body || active === link) {
        frame.focus();
      }
    });
    frame.addEventListener("error", () => {
      if (guided || loaded) return;
      clearTimeout(timer);
      guide(false);
    });
    if (slot) slot.hidden = true;
    preview.appendChild(frame);
  });
})();
