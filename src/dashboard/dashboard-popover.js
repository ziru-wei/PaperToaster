// Floating popovers for the views menu and the filter editors. They stack:
// a popover opened from inside another stays above it, a click outside closes
// every popover it is not inside, and Escape closes the topmost one.

const stack = [];

function closeAbove(index) {
  while (stack.length > index + 1) stack[stack.length - 1].close();
}

document.addEventListener("pointerdown", (event) => {
  if (!stack.length) return;
  const target = event.target;
  // Keep every popover up to the one the press landed in (or whose anchor it hit).
  let keep = -1;
  stack.forEach((popover, index) => {
    if (
      popover.element.contains(target) ||
      popover.anchor?.contains?.(target) ||
      (popover.toggleSelector && target?.closest?.(popover.toggleSelector))
    ) keep = index;
  });
  closeAbove(keep);
}, true);

document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || !stack.length || event.isComposing) return;
  // A field that handles Escape itself (cancelling a rename) keeps the popover open.
  if (event.target?.closest?.("[data-escape-local]")) return;
  event.preventDefault();
  event.stopPropagation();
  stack[stack.length - 1].close();
}, true);

export function closeAllPopovers() {
  closeAbove(-1);
}

export function isPopoverOpen(className) {
  return stack.some((popover) => popover.element.classList.contains(className));
}

// `anchor` is an element (or a DOMRect-like object) to open under; `align`
// "end" lines the popover's right edge up with the anchor's.
// `toggleSelector` names the button that opens it, so pressing that button
// again (even after a re-render replaced it) is left to close it.
export function openPopover({ anchor, className = "", label = "", align = "start", toggleSelector = "", onClose } = {}) {
  const element = document.createElement("div");
  element.className = ["click-menu", "dashboard-popover", className].filter(Boolean).join(" ");
  element.setAttribute("role", "dialog");
  if (label) element.setAttribute("aria-label", label);
  document.body.append(element);

  const anchorElement = anchor instanceof Element ? anchor : null;
  const popover = {
    element,
    anchor: anchorElement,
    toggleSelector,
    closed: false,
    close() {
      if (popover.closed) return;
      const index = stack.indexOf(popover);
      if (index >= 0) {
        closeAbove(index);
        stack.splice(index, 1);
      }
      popover.closed = true;
      element.remove();
      window.removeEventListener("resize", popover.position);
      onClose?.();
    },
    position() {
      if (popover.closed) return;
      // A re-render may replace the anchor; the popover then stays where it is.
      if (anchorElement && !anchorElement.isConnected && element.style.top) return;
      const rect = anchorElement ? anchorElement.getBoundingClientRect() : anchor;
      if (!rect) return;
      const width = element.offsetWidth;
      const height = element.offsetHeight;
      const margin = 8;
      let left = align === "end" ? rect.right - width : rect.left;
      left = Math.max(margin, Math.min(left, window.innerWidth - width - margin));
      let top = rect.bottom + 6;
      if (top + height > window.innerHeight - margin && rect.top - height - 6 > margin) top = rect.top - height - 6;
      element.style.left = `${Math.round(left)}px`;
      element.style.top = `${Math.round(Math.max(margin, top))}px`;
    }
  };
  stack.push(popover);
  window.addEventListener("resize", popover.position);
  return popover;
}
