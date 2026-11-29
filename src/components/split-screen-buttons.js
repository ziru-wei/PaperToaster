import {
  requestDockedSidePanel,
  requestSidePanelPopOut,
  requestSplitScreenSwitch
} from "../shared/side-panel-window.js";

// Three icon buttons for where the side panel lives:
// - Side panel: docked inside this browser window (closes its own window if it has one).
// - New window: the panel moves to a window of its own (on the second screen if there is one).
// - Switch windows: the browser window and the panel window trade places.
export function attachSplitScreenButtons({ sidePanel, newWindow, switchWindows } = {}, { onError } = {}) {
  // chrome.sidePanel.open needs the click's user gesture, so the window id is known up front.
  let windowId = null;
  chrome.windows?.getCurrent?.().then((current) => {
    windowId = Number.isInteger(current?.id) ? current.id : null;
  }).catch(() => {});

  const run = (action) => () => {
    Promise.resolve().then(action).catch((error) => onError?.(error));
  };

  sidePanel?.addEventListener("click", () => {
    let opened = null;
    if (Number.isInteger(windowId) && typeof chrome.sidePanel?.open === "function") {
      // Called right in the click handler so Chrome sees the gesture.
      opened = chrome.sidePanel.open({ windowId });
    }
    Promise.resolve(opened)
      .then(() => requestDockedSidePanel({ windowId, opened: Boolean(opened) }))
      .catch((error) => onError?.(error));
  });
  newWindow?.addEventListener("click", run(requestSidePanelPopOut));
  switchWindows?.addEventListener("click", run(requestSplitScreenSwitch));
}
