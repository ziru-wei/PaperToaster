// Moves the side panel into a window of its own, so it can live on another
// screen. The popped-out page keeps reading the same session state and
// broadcasts as the docked panel, so it stays in step with the browser window.

import { MessageType } from "../shared/messages.js";
import { getPoppedOutSidePanelUrl } from "../shared/side-panel-window.js";

const POPOUT_WINDOW_KEY = "sidePanelPopoutWindowId";
// Where the user last put the window, so it reopens on the same screen.
const POPOUT_BOUNDS_KEY = "sidePanelPopoutBounds";
const POPOUT_WIDTH = 460;
let fallbackPopoutWindowId = null;

export async function getSidePanelPopoutWindowId() {
  const stored = chrome.storage?.session
    ? (await chrome.storage.session.get(POPOUT_WINDOW_KEY))[POPOUT_WINDOW_KEY]
    : fallbackPopoutWindowId;
  if (!Number.isInteger(stored)) return null;
  const popout = await chrome.windows.get(stored).catch(() => null);
  if (!popout) {
    await setPopoutWindowId(null);
    return null;
  }
  return stored;
}

async function setPopoutWindowId(windowId) {
  fallbackPopoutWindowId = windowId;
  if (!chrome.storage?.session) return;
  if (Number.isInteger(windowId)) {
    await chrome.storage.session.set({ [POPOUT_WINDOW_KEY]: windowId });
  } else {
    await chrome.storage.session.remove(POPOUT_WINDOW_KEY);
  }
}

export async function popOutSidePanel(sender) {
  let windowId = await getSidePanelPopoutWindowId();
  if (windowId) {
    await chrome.windows.update(windowId, { focused: true });
  } else {
    const created = await createPopoutWindow(sender?.tab?.windowId);
    windowId = created?.id ?? null;
    await setPopoutWindowId(windowId);
  }

  await closeDockedSidePanels();
  return { ok: true, windowId };
}

// Tries, in order: where the user last left the window (e.g. on a second
// screen), just right of the browser window, then over its right edge. Chrome
// refuses bounds that are mostly off screen, so each miss falls to the next.
async function createPopoutWindow(sourceWindowId) {
  const source = Number.isInteger(sourceWindowId)
    ? await chrome.windows.get(sourceWindowId).catch(() => null)
    : null;
  const candidates = [];
  const saved = await readSavedBounds();
  if (saved) candidates.push(saved);
  if (source) {
    const top = source.top ?? 0;
    const height = source.height;
    const sourceLeft = source.left ?? 0;
    const sourceWidth = source.width ?? 0;
    candidates.push({ left: sourceLeft + sourceWidth, top, width: POPOUT_WIDTH, height });
    candidates.push({
      left: Math.max(sourceLeft, sourceLeft + sourceWidth - POPOUT_WIDTH),
      top,
      width: POPOUT_WIDTH,
      height
    });
  }
  candidates.push({ width: POPOUT_WIDTH });

  let lastError = null;
  for (const bounds of candidates) {
    try {
      return await chrome.windows.create({
        url: getPoppedOutSidePanelUrl(),
        type: "popup",
        focused: true,
        ...bounds
      });
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error("Could not open the side panel window.");
}

async function readSavedBounds() {
  const data = await chrome.storage.local.get(POPOUT_BOUNDS_KEY).catch(() => ({}));
  const bounds = data?.[POPOUT_BOUNDS_KEY];
  if (!bounds || ![bounds.left, bounds.top, bounds.width, bounds.height].every(Number.isFinite)) {
    return null;
  }
  return { left: bounds.left, top: bounds.top, width: bounds.width, height: bounds.height };
}

async function saveBounds(windowId) {
  const popout = await chrome.windows.get(windowId).catch(() => null);
  if (!popout || popout.state !== "normal") return;
  const { left, top, width, height } = popout;
  await chrome.storage.local.set({ [POPOUT_BOUNDS_KEY]: { left, top, width, height } }).catch(() => {});
}

// The docked panels close themselves on this broadcast (the popped-out one ignores it).
async function closeDockedSidePanels() {
  await chrome.runtime.sendMessage({ type: MessageType.SIDE_PANEL_POPPED_OUT }).catch(() => {
    // No docked panel is open.
  });
  if (typeof chrome.sidePanel?.close !== "function") return;
  const windows = await chrome.windows.getAll({ windowTypes: ["normal"] }).catch(() => []);
  await Promise.all(windows.map((browserWindow) => (
    Promise.resolve()
      .then(() => chrome.sidePanel.close({ windowId: browserWindow.id }))
      .catch(() => {})
  )));
}

export function registerSidePanelPopout() {
  chrome.windows.onBoundsChanged?.addListener(async (changedWindow) => {
    if (changedWindow?.id && changedWindow.id === await getSidePanelPopoutWindowId()) {
      await saveBounds(changedWindow.id);
    }
  });

  chrome.windows.onRemoved.addListener(async (windowId) => {
    const stored = chrome.storage?.session
      ? (await chrome.storage.session.get(POPOUT_WINDOW_KEY))[POPOUT_WINDOW_KEY]
      : fallbackPopoutWindowId;
    if (stored === windowId) await setPopoutWindowId(null);
  });
}
