import { requestSidePanelPopOut, requestSplitScreenSwitch } from "../shared/side-panel-window.js";

// The split-screen button opens a small menu:
// - Split: the side panel moves to its own window (on the second screen if there is one).
// - Switch: the browser window and the panel window trade places.
// Needs click-menu.css on the page.
export function attachSplitScreenMenu(button, { onError } = {}) {
  if (!button) return;
  const menu = document.createElement("div");
  menu.className = "click-menu split-screen-menu";
  menu.setAttribute("role", "menu");
  menu.hidden = true;
  Object.assign(menu.style, { position: "fixed", minWidth: "150px", zIndex: "1000" });
  menu.append(
    createItem("Split", "Open the side panel in its own window", requestSidePanelPopOut),
    createItem("Switch", "Swap the browser window and the side panel window", requestSplitScreenSwitch)
  );
  document.body.append(menu);
  button.setAttribute("aria-haspopup", "menu");
  button.setAttribute("aria-expanded", "false");

  function createItem(label, title, action) {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "click-menu-item";
    item.setAttribute("role", "menuitem");
    item.title = title;
    item.textContent = label;
    item.addEventListener("click", () => {
      close();
      action().catch((error) => onError?.(error));
    });
    return item;
  }

  function open() {
    menu.hidden = false;
    const rect = button.getBoundingClientRect();
    const width = menu.offsetWidth;
    menu.style.top = `${Math.round(rect.bottom + 4)}px`;
    menu.style.left = `${Math.round(Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8)))}px`;
    button.setAttribute("aria-expanded", "true");
    menu.querySelector("button")?.focus({ preventScroll: true });
  }

  function close() {
    menu.hidden = true;
    button.setAttribute("aria-expanded", "false");
  }

  button.addEventListener("click", (event) => {
    event.stopPropagation();
    if (menu.hidden) open();
    else close();
  });
  document.addEventListener("pointerdown", (event) => {
    if (!menu.hidden && !menu.contains(event.target) && !button.contains(event.target)) close();
  }, true);
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !menu.hidden) {
      close();
      button.focus({ preventScroll: true });
    }
  });
  window.addEventListener("blur", close);
}
