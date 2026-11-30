import { MessageType } from "./messages.js";

// The side panel can also run in a window of its own ("popped out"), e.g. on a
// second screen. That copy is the same page with ?popout=1, and it follows the
// browser window the user last worked in instead of the window it sits in.

export const SIDE_PANEL_PATH = "src/sidepanel/sidepanel.html";
const POPOUT_PARAM = "popout";

export function getPoppedOutSidePanelUrl() {
  return chrome.runtime.getURL(`${SIDE_PANEL_PATH}?${POPOUT_PARAM}=1`);
}

export function isPoppedOutSidePanel() {
  try {
    const { pathname, search } = globalThis.location || {};
    return String(pathname || "").endsWith(`/${SIDE_PANEL_PATH}`) &&
      new URLSearchParams(search || "").get(POPOUT_PARAM) === "1";
  } catch {
    return false;
  }
}

// The normal browser window the popped-out panel is linked to: the one last focused.
// While the panel's own window has focus, getLastFocused can come back empty or
// with that window, so fall back to the normal window focused before it, then to any.
let lastNormalWindowId = null;
try {
  chrome.windows?.onFocusChanged?.addListener(async (windowId) => {
    if (windowId === chrome.windows.WINDOW_ID_NONE) return;
    const focused = await chrome.windows.get(windowId).catch(() => null);
    if (focused?.type === "normal") lastNormalWindowId = windowId;
  });
} catch {
  // Not an extension page.
}

export async function getLinkedBrowserWindow({ populate = false } = {}) {
  const lastFocused = await chrome.windows.getLastFocused({ populate, windowTypes: ["normal"] }).catch(() => null);
  if (lastFocused?.type === "normal") {
    lastNormalWindowId = lastFocused.id;
    return lastFocused;
  }
  if (Number.isInteger(lastNormalWindowId)) {
    const remembered = await chrome.windows.get(lastNormalWindowId, { populate }).catch(() => null);
    if (remembered?.type === "normal") return remembered;
  }
  const windows = await chrome.windows.getAll({ populate, windowTypes: ["normal"] }).catch(() => []);
  return windows.find((item) => item.focused) || windows[0] || null;
}

// New tabs opened from the popped-out panel belong in that browser window, not the panel's own.
export async function getTabTargetWindowId() {
  if (!isPoppedOutSidePanel()) return null;
  const linkedWindow = await getLinkedBrowserWindow();
  return Number.isInteger(linkedWindow?.id) ? linkedWindow.id : null;
}

export async function requestSidePanelPopOut() {
  const response = await chrome.runtime.sendMessage({ type: MessageType.POP_OUT_SIDE_PANEL });
  if (!response?.ok) {
    throw new Error(response?.error || "Could not open the side panel in a new window.");
  }
  return response;
}

export async function requestSplitScreenSwitch() {
  const response = await chrome.runtime.sendMessage({ type: MessageType.SWITCH_SPLIT_SCREEN });
  if (!response?.ok) {
    throw new Error(response?.error || "Could not switch the windows.");
  }
  return response;
}

// Back to the docked side panel: the panel's own window closes.
export async function requestDockedSidePanel({ windowId = null, opened = false } = {}) {
  const response = await chrome.runtime.sendMessage({ type: MessageType.DOCK_SIDE_PANEL, windowId, opened });
  if (!response?.ok) {
    throw new Error(response?.error || "Could not open the side panel.");
  }
  return response;
}
