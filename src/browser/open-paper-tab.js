import {
  getDocumentMemoryKey,
  getLocalPdfHashFromUrl,
  getLocalPdfViewerUrl,
  isReaderUrl,
  normalizeDocumentUrl,
  unwrapReaderUrl
} from "../storage/document-key.js";
import { getTabTargetWindowId } from "../shared/side-panel-window.js";

export async function openPaperUrlInExistingTab(url) {
  const targetUrl = normalizeOpenableUrl(url);
  if (!targetUrl) {
    throw new Error("No openable paper URL is available.");
  }

  const existingTab = await findExistingPaperTab(targetUrl);
  if (existingTab) {
    await focusTab(existingTab);
    return {
      action: "focused",
      tabId: existingTab.id,
      windowId: existingTab.windowId,
      url: existingTab.url || ""
    };
  }

  const createdTab = await createTab(targetUrl);
  return {
    action: "created",
    tabId: createdTab?.id || null,
    windowId: createdTab?.windowId || null,
    url: createdTab?.url || targetUrl
  };
}

export async function openExtensionPageInExistingTab(url) {
  const targetUrl = normalizeExtensionPageUrl(url);
  if (!targetUrl) {
    throw new Error("No valid extension page URL is available.");
  }

  const tabs = await chrome.tabs.query({});
  // The same page with other view settings in its address (?view=…) is still that page.
  const targetPage = getPagePath(targetUrl);
  const existingTab = tabs.find((tab) => (
    Number.isInteger(tab?.id) && normalizeExtensionPageUrl(tab.url) === targetUrl
  )) || tabs.find((tab) => (
    Number.isInteger(tab?.id) && getPagePath(normalizeExtensionPageUrl(tab.url || tab.pendingUrl)) === targetPage
  ));
  if (existingTab) {
    await focusTab(existingTab);
    return {
      action: "focused",
      tabId: existingTab.id,
      windowId: existingTab.windowId,
      url: existingTab.url || targetUrl
    };
  }

  const createdTab = await createTab(targetUrl);
  return {
    action: "created",
    tabId: createdTab?.id || null,
    windowId: createdTab?.windowId || null,
    url: createdTab?.url || targetUrl
  };
}

async function createTab(url) {
  const windowId = await getTabTargetWindowId();
  return chrome.tabs.create(Number.isInteger(windowId) ? { url, windowId } : { url });
}

function getPagePath(url) {
  if (!url) return "";
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return "";
  }
}

// A tab's paper address: a Reader tab stands for the paper it shows.
function getTabPaperUrl(tab) {
  return unwrapReaderUrl(tab?.url || tab?.pendingUrl || "");
}

async function findExistingPaperTab(targetUrl) {
  const targetNormalizedUrl = normalizeDocumentUrl(targetUrl);
  const targetDocumentKey = getDocumentMemoryKey(targetUrl);
  const tabs = await chrome.tabs.query({});

  for (const tab of tabs) {
    if (!isUsableBrowserTab(tab)) {
      continue;
    }

    if (normalizeDocumentUrl(getTabPaperUrl(tab)) === targetNormalizedUrl) {
      return tab;
    }
  }

  if (!targetDocumentKey) {
    return null;
  }

  return tabs.find((tab) => (
    isUsableBrowserTab(tab) &&
    getDocumentMemoryKey(getTabPaperUrl(tab)) === targetDocumentKey
  )) || null;
}

async function focusTab(tab) {
  if (Number.isInteger(tab.windowId)) {
    await chrome.windows.update(tab.windowId, { focused: true });
  }

  await chrome.tabs.update(tab.id, { active: true });
}

// The papers open in browser tabs right now, by document key.
export async function getOpenPaperDocumentKeys() {
  const tabs = await chrome.tabs.query({}).catch(() => []);
  const keys = new Set();
  for (const tab of tabs) {
    if (!isUsableBrowserTab(tab)) continue;
    const key = getDocumentMemoryKey(getTabPaperUrl(tab));
    if (key) keys.add(key);
  }
  return keys;
}

function isUsableBrowserTab(tab) {
  const url = tab?.url || tab?.pendingUrl || "";
  return Number.isInteger(tab?.id) && (Boolean(normalizeOpenableUrl(url)) || isReaderUrl(url));
}

export function normalizeOpenableUrl(url) {
  const value = String(url || "").trim();
  if (!value) {
    return "";
  }

  try {
    const parsed = new URL(value);
    // Saved local PDFs open in this device's viewer page; a URL synced from
    // another device may carry that device's extension ID.
    const localPdfHash = getLocalPdfHashFromUrl(parsed.href);
    if (localPdfHash) return getLocalPdfViewerUrl(localPdfHash);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : "";
  } catch {
    return "";
  }
}

function normalizeExtensionPageUrl(url) {
  const value = String(url || "").trim();
  if (!value || !globalThis.chrome?.runtime?.getURL) {
    return "";
  }

  try {
    const parsed = new URL(value);
    const extensionBase = new URL(chrome.runtime.getURL("/"));
    if (parsed.protocol !== extensionBase.protocol || parsed.host !== extensionBase.host) {
      return "";
    }
    parsed.hash = "";
    return parsed.href;
  } catch {
    return "";
  }
}
