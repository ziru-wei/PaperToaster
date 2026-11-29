// Moves the side panel into a window of its own ("split-screen mode"). The
// popped-out page keeps reading the same session state and broadcasts as the
// docked panel, so it stays in step with the browser window.
//
// Layout when it opens:
// - With a second screen, the panel window fills that screen and the browser
//   window fills its own.
// - With one screen, the two share it: browser on the left, panel on the right.
// Then every Reader in the browser window switches to a reading layout sized
// for its new shape (see applySplitLayout in reader.js).
//
// "Switch" swaps the two windows' places and leaves the Readers' layout alone.

import { MessageType } from "../shared/messages.js";
import { getPoppedOutSidePanelUrl } from "../shared/side-panel-window.js";
import { isReaderUrl } from "../storage/document-key.js";

const POPOUT_WINDOW_KEY = "sidePanelPopoutWindowId";
const SWITCHED_KEY = "sidePanelPopoutSwitched";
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
    await closeDockedSidePanels();
    return { ok: true, windowId };
  }

  const sourceWindowId = sender?.tab?.windowId;
  const source = Number.isInteger(sourceWindowId)
    ? await chrome.windows.get(sourceWindowId).catch(() => null)
    : null;
  const layout = await planSplitLayout(source);

  const created = await createPopoutWindow(layout.popoutCandidates);
  windowId = created?.id ?? null;
  await setPopoutWindowId(windowId);
  await setSwitched(false);
  await closeDockedSidePanels();

  if (source && layout.sourceBounds) {
    await fitWindow(source, layout.sourceBounds);
  }
  if (source) {
    await applyReaderLayout(source.id, "split");
  }
  return { ok: true, windowId, secondScreen: layout.secondScreen };
}

export async function switchSplitScreen(sender) {
  let popoutId = await getSidePanelPopoutWindowId();
  if (!popoutId) {
    // Nothing to swap yet: split first, then swap.
    const result = await popOutSidePanel(sender);
    popoutId = result.windowId;
  }
  const popout = Number.isInteger(popoutId) ? await chrome.windows.get(popoutId).catch(() => null) : null;
  const browserWindowId = sender?.tab?.windowId;
  const browserWindow = Number.isInteger(browserWindowId)
    ? await chrome.windows.get(browserWindowId).catch(() => null)
    : await chrome.windows.getLastFocused({ windowTypes: ["normal"] }).catch(() => null);
  if (!popout || !browserWindow) {
    throw new Error("Both the browser window and the side panel window need to be open.");
  }

  // Read both places before either moves (a maximized window reports its full size).
  const browserBounds = windowRect(browserWindow);
  const popoutBounds = windowRect(popout);
  await fitWindow(browserWindow, popoutBounds);
  await fitWindow(popout, browserBounds);

  // The Readers keep their page layout and zoom; only the windows move.
  const switched = !(await isSwitched());
  await setSwitched(switched);
  return { ok: true, switched };
}

// Back to the docked panel: the panel's own window closes and the browser
// window gets its side panel again.
export async function dockSidePanel(message, sender) {
  const popoutId = await getSidePanelPopoutWindowId();
  const windowId = Number.isInteger(message?.windowId) ? message.windowId : sender?.tab?.windowId;
  if (!message?.opened && Number.isInteger(windowId) && typeof chrome.sidePanel?.open === "function") {
    await chrome.sidePanel.open({ windowId }).catch((error) => {
      console.debug("[Paper Toaster] Could not open the side panel", error);
    });
  }
  if (popoutId) {
    await setPopoutWindowId(null);
    await setSwitched(false);
    await chrome.windows.remove(popoutId).catch(() => {});
  }
  return { ok: true };
}

async function isSwitched() {
  if (!chrome.storage?.session) return false;
  return Boolean((await chrome.storage.session.get(SWITCHED_KEY))[SWITCHED_KEY]);
}

async function setSwitched(switched) {
  if (!chrome.storage?.session) return;
  await chrome.storage.session.set({ [SWITCHED_KEY]: Boolean(switched) });
}

// ---- Screens

async function getDisplays() {
  if (!chrome.system?.display?.getInfo) return [];
  const displays = await chrome.system.display.getInfo().catch(() => []);
  return displays.filter((display) => display?.workArea && display.isEnabled !== false);
}

function overlapArea(a, b) {
  const width = Math.min(a.left + a.width, b.left + b.width) - Math.max(a.left, b.left);
  const height = Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top);
  return width > 0 && height > 0 ? width * height : 0;
}

function windowRect(browserWindow) {
  return {
    left: browserWindow.left ?? 0,
    top: browserWindow.top ?? 0,
    width: browserWindow.width ?? 0,
    height: browserWindow.height ?? 0
  };
}

// The screen holding most of the window (the primary screen when unknown).
function findDisplayForWindow(displays, browserWindow) {
  if (!browserWindow) return displays.find((display) => display.isPrimary) || displays[0] || null;
  const rect = windowRect(browserWindow);
  let best = null;
  let bestArea = 0;
  for (const display of displays) {
    const area = overlapArea(rect, display.bounds || display.workArea);
    if (area > bestArea) {
      best = display;
      bestArea = area;
    }
  }
  return best || displays.find((display) => display.isPrimary) || displays[0] || null;
}

function areaOf(display) {
  return (display.workArea.width || 0) * (display.workArea.height || 0);
}

function workAreaBounds(display) {
  const { left, top, width, height } = display.workArea;
  return { left, top, width, height };
}

export async function planSplitLayout(source) {
  const displays = await getDisplays();
  const sourceDisplay = findDisplayForWindow(displays, source);
  const others = displays
    .filter((display) => display !== sourceDisplay && display.id !== sourceDisplay?.id)
    .sort((a, b) => areaOf(b) - areaOf(a));
  const fallbacks = source ? fallbackPopoutBounds(source) : [];

  if (sourceDisplay && others.length) {
    return {
      secondScreen: true,
      popoutCandidates: [workAreaBounds(others[0]), ...fallbacks, { width: POPOUT_WIDTH }],
      sourceBounds: workAreaBounds(sourceDisplay)
    };
  }

  if (sourceDisplay) {
    const area = workAreaBounds(sourceDisplay);
    const panelWidth = Math.min(POPOUT_WIDTH, Math.floor(area.width / 2));
    return {
      secondScreen: false,
      popoutCandidates: [
        { left: area.left + area.width - panelWidth, top: area.top, width: panelWidth, height: area.height },
        ...fallbacks,
        { width: POPOUT_WIDTH }
      ],
      sourceBounds: { left: area.left, top: area.top, width: area.width - panelWidth, height: area.height }
    };
  }

  return { secondScreen: false, popoutCandidates: [...fallbacks, { width: POPOUT_WIDTH }], sourceBounds: null };
}

// Without screen info: just right of the browser window, then over its right edge.
function fallbackPopoutBounds(source) {
  const { left, top, width, height } = windowRect(source);
  return [
    { left: left + width, top, width: POPOUT_WIDTH, height },
    { left: Math.max(left, left + width - POPOUT_WIDTH), top, width: POPOUT_WIDTH, height }
  ];
}

// Chrome refuses bounds that are mostly off screen, so each miss falls to the next.
async function createPopoutWindow(candidates) {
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

async function fitWindow(browserWindow, bounds) {
  if (browserWindow.state === "fullscreen" || browserWindow.state === "locked-fullscreen") return;
  try {
    if (browserWindow.state !== "normal") {
      // A maximized or minimized window ignores new bounds.
      await chrome.windows.update(browserWindow.id, { state: "normal" });
    }
    await chrome.windows.update(browserWindow.id, { ...bounds });
  } catch {
    // Chrome refuses bounds mostly off screen; pull them onto the nearest screen.
    const clamped = await clampToScreen(bounds);
    if (clamped) {
      await chrome.windows.update(browserWindow.id, clamped).catch((error) => {
        console.debug("[Paper Toaster] Could not move the window", error);
      });
    }
  }
}

async function clampToScreen(bounds) {
  const displays = await getDisplays();
  if (!displays.length) return null;
  const display = findDisplayForWindow(displays, bounds);
  const area = display.workArea;
  const width = Math.min(bounds.width, area.width);
  const height = Math.min(bounds.height, area.height);
  return {
    width,
    height,
    left: Math.min(Math.max(bounds.left, area.left), area.left + area.width - width),
    top: Math.min(Math.max(bounds.top, area.top), area.top + area.height - height)
  };
}

// ---- Readers in the browser window

async function applyReaderLayout(windowId, mode) {
  const tabs = await chrome.tabs.query({ windowId }).catch(() => []);
  const framed = chrome.storage?.session
    ? (await chrome.storage.session.get("readerFramedTabs").catch(() => ({}))).readerFramedTabs || {}
    : {};
  await Promise.all(tabs
    .filter((tab) => isReaderUrl(tab.url) || Object.hasOwn(framed, tab.id))
    .map((tab) => chrome.tabs.sendMessage(tab.id, { type: MessageType.READER_APPLY_SPLIT_LAYOUT, mode }).catch(() => {})));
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
  chrome.windows.onRemoved.addListener(async (windowId) => {
    const stored = chrome.storage?.session
      ? (await chrome.storage.session.get(POPOUT_WINDOW_KEY))[POPOUT_WINDOW_KEY]
      : fallbackPopoutWindowId;
    if (stored === windowId) {
      await setPopoutWindowId(null);
      await setSwitched(false);
    }
  });
}
